import { createPatch, OMIT_HEADERS } from "diff"
import { z } from "zod"
import { issueFields, loadTarget, writeTarget } from "./github.ts"
import { invalidateIssue } from "./thread.ts"

function commentId(path: string) {
  return path === "body" ? undefined : Number(path.slice("comment/".length))
}

const emptyOldText = "oldText 不能为空，插入或追加时请提供相邻的唯一原文。"

const change = z.strictObject({
  path: z.string().regex(/^(?:body|comment\/[1-9]\d*)$/)
    .refine(path => path === "body" || Number.isSafeInteger(commentId(path)), "评论 ID 超出范围")
    .describe("正文用 body，已有评论用 comment/<数字 ID>"),
  oldText: z.string().min(1, emptyOldText).describe("非空且在该目标中唯一匹配的原文，不含行号"),
  newText: z.string().describe("替换后的文本，空串表示删除。插入或追加时保留定位原文，按需写出换行"),
})

export const editInput = z.strictObject({
  ...issueFields,
  edits: z.array(change).min(1).describe("一次修改正文或多条评论。各项独立匹配同一份原文，范围不能重叠"),
  dryRun: z.boolean().optional().describe("仅预览 diff 不提交，默认 false"),
})

function locate(source: string, text: string, where: string) {
  if (!text) throw new Error(where + " " + emptyOldText)
  if (!source) throw new Error(where + " 目标为空，没有可替换的原文。")
  const hits: number[] = []
  // Advance one character so overlapping matches such as "aa" in "aaa" count too.
  for (let at = source.indexOf(text); at !== -1; at = source.indexOf(text, at + 1)) {
    hits.push(at)
    if (hits.length > 5) break
  }
  if (!hits.length) throw new Error(where + " 未找到原文，请用 github-issue-read 核对最新内容及空白。")
  if (hits.length === 1) return hits[0]

  const hints = hits.slice(0, 5).map(at => {
    const before = source.slice(0, at)
    const line = before.split("\n").length
    const column = Array.from(before.slice(before.lastIndexOf("\n") + 1)).length + 1
    const left = before.slice(-60).split("\n").slice(-3).join("\n")
    const right = source.slice(at, at + 100).split("\n", 3).join("\n")
    return "第 " + line + " 行第 " + column + " 列 " + JSON.stringify(left + right)
  })
  const count = hits.length > 5 ? "多处（仅列前 5 处）" : hits.length + " 处"
  throw new Error(where + " 匹配到 " + count + "，请在 oldText 和 newText 中保留更多上下文。\n" + hints.join("\n"))
}

type Change = z.infer<typeof change> & { index: number }

export function replaceText(body: string, edits: Change[]) {
  const source = body.replace(/\r\n?/g, "\n")
  const ranges = edits.map(({ path, oldText, newText, index }) => {
    const where = path + " 的 edits[" + index + "]"
    const text = oldText.replace(/\r\n?/g, "\n")
    const start = locate(source, text, where)
    return { start, end: start + text.length, newText, where }
  }).sort((a, b) => a.start - b.start)

  // Map the sorted LF offsets back to the original Markdown without rewriting untouched lines.
  const crlf = Array.from(body.matchAll(/\r\n/g), ({ index }, i) => index - i)
  let extra = 0
  function rawIndex(offset: number) {
    while (extra < crlf.length && crlf[extra] < offset) extra++
    return offset + extra
  }

  const newline = body.match(/\r\n?|\n/)?.[0] ?? "\n"
  const parts: string[] = []
  function append(text: string) {
    if (!text) return
    // Deleting text between a lone CR and LF must leave two line breaks.
    if (text.startsWith("\n") && parts.at(-1)?.endsWith("\r")) parts.push("\n")
    parts.push(text)
  }

  let cursor = 0
  for (const { start, end, newText, where } of ranges) {
    if (start < cursor) throw new Error(where + " 与其他修改范围重叠，请合并为一处。")
    append(body.slice(rawIndex(cursor), rawIndex(start)))
    const endings = body.slice(rawIndex(start), rawIndex(end)).match(/\r\n?|\n/g) ?? []
    for (const [i, line] of newText.split(/\r\n?|\n/).entries()) {
      if (i) append(endings[i - 1] ?? endings.at(-1) ?? newline)
      append(line)
    }
    cursor = end
  }
  append(body.slice(rawIndex(cursor)))
  return parts.join("")
}

function diff(before: string, after: string) {
  const patch = createPatch("", before, after, undefined, undefined, {
    context: 1, headerOptions: OMIT_HEADERS, timeout: 300,
  })
  if (!patch) return "差异较大，已省略 diff。"
  return patch.length > 8_000 ? patch.slice(0, 8_000) + "\n… diff 已截断" : patch.replace(/\r?\n$/, "")
}

type Document = Awaited<ReturnType<typeof loadTarget>> & { updated: string }

export async function edit(input: z.infer<typeof editInput>, signal: AbortSignal) {
  // Match every target before the first write. Keep the original indices for diagnostics.
  const documents = new Map<string, Document>()
  const edits = input.edits.map((item, index) => ({ ...item, index }))
  for (const [name, items] of Map.groupBy(edits, item => item.path)) {
    const target = await loadTarget({ repo: input.repo, issue: input.issue, commentId: commentId(name) }, signal)
    documents.set(name, { ...target, updated: replaceText(target.body, items) })
  }

  const results: string[] = []
  const committed: string[] = []
  for (const [name, { url, repo, path, body, updated }] of documents) {
    if (updated === body) {
      results.push(url + " · 内容无变化，未提交。")
      continue
    }
    if (!input.dryRun) {
      try {
        const saved = await writeTarget(path, updated, signal)
        if (saved.html_url !== url || saved.body !== updated) {
          throw new Error("GitHub 返回的链接或内容与预期不符。")
        }
        committed.push(name)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        const previous = committed.length ? "已提交 " + committed.join("、") + "。\n" : ""
        throw new Error(previous + url + " · 无法确认写入结果，后续目标未写入。请先用 github-issue-read 核实再决定是否重试。\n" + detail)
      } finally {
        invalidateIssue(repo, input.issue)
      }
    }
    results.push(url + (input.dryRun ? " · 预览，未提交\n" : " · 已提交\n") + diff(body, updated))
  }
  return results.join("\n\n")
}
