import { createPatch, OMIT_HEADERS } from "diff"
import { z } from "zod"
import { loadTarget, targetFields, writeTarget } from "./github.ts"

const pair = z.strictObject({
  oldText: z.string().describe("要替换的唯一原文，不含行号"),
  newText: z.string().describe("替换后的文本，空串表示删除"),
})
type Pair = z.infer<typeof pair>
export const editInput = z.strictObject({
  ...targetFields,
  oldText: z.string().optional().describe("单处替换的唯一原文，不含行号；仅原内容为空时可传空串"),
  newText: z.string().optional().describe("替换后的文本，空串表示删除"),
  edits: z.array(pair).min(1).optional().describe("批量替换数组（与 oldText/newText 互斥），各项基于同一份原文匹配且不重叠"),
  dryRun: z.boolean().optional().describe("仅预览 diff 不提交，默认 false"),
})

function replacements({ edits, oldText, newText }: z.infer<typeof editInput>): Pair[] {
  if (edits && oldText === undefined && newText === undefined) return edits
  if (!edits && oldText !== undefined && newText !== undefined) return [{ oldText, newText }]
  throw new Error("传入一对 oldText、newText，或只传 edits 数组。")
}

export function replaceText(body: string, edits: Pair[]) {
  const source = body.replaceAll("\r\n", "\n")
  const crlf = Array.from(body.matchAll(/\r\n/g), (match, i) => match.index - i)
  const rawIndex = (index: number) => index + crlf.filter(position => position < index).length
  const ranges = edits.map(({ oldText, newText }, index) => {
    const label = "第 " + (index + 1) + " 处"
    const needle = oldText.replaceAll("\r\n", "\n")
    if (!needle && (body || edits.length > 1)) throw new Error(label + "原文为空，仅允许填入空正文。")
    const at = source.indexOf(needle)
    if (at === -1) throw new Error(label + "未找到原文，请用 read 查看最新内容。")
    if (needle && source.indexOf(needle, at + 1) !== -1) {
      throw new Error(label + "原文匹配多次，请增加上下文。")
    }
    const start = rawIndex(at)
    const end = rawIndex(at + needle.length)
    const newline = body.slice(start, end).match(/\r?\n/)?.[0] ?? body.match(/\r?\n/)?.[0] ?? "\n"
    return { start, end, replacement: newText.replace(/\r?\n/g, newline) }
  }).sort((a, b) => a.start - b.start)

  let cursor = 0
  let result = ""
  for (const { start, end, replacement } of ranges) {
    if (start < cursor) throw new Error("替换范围重叠，请合并相交片段。")
    result += body.slice(cursor, start) + replacement
    cursor = end
  }
  return result + body.slice(cursor)
}

function diff(before: string, after: string) {
  const patch = createPatch("", before, after, undefined, undefined, {
    context: 1, headerOptions: OMIT_HEADERS, timeout: 300,
  })
  if (!patch) return "差异较大，已省略 diff。"
  return patch.length > 8_000 ? patch.slice(0, 8_000) + "\n… diff 已截断" : patch.replace(/\r?\n$/, "")
}

export async function edit(input: z.infer<typeof editInput>, signal: AbortSignal) {
  const edits = replacements(input)
  const { url, path, body } = await loadTarget(input, signal)
  const updated = replaceText(body, edits)
  if (updated === body) return url + " · 内容无变化，未提交。"
  if (input.dryRun) return url + " · 预览，未提交\n" + diff(body, updated)

  try {
    const saved = await writeTarget(path, updated, signal)
    if (saved.html_url !== url || saved.body !== updated) {
      throw new Error("GitHub 返回的链接或内容与预期不符。")
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(url + " · 无法确认写入结果，请先用 read 核实再决定是否重试。\n" + detail)
  }
  return url + " · 已提交\n" + diff(body, updated)
}
