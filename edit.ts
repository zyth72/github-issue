import { createPatch, OMIT_HEADERS } from "diff"
import { z } from "zod"
import { issueFields, loadTarget, writeTarget } from "./github.ts"
import { applyUpdate, parsePatch } from "./patch.ts"
import { invalidateIssue } from "./thread.ts"

export const editInput = z.strictObject({
  ...issueFields,
  patch: z.string().min(1).describe("完整的 Codex apply_patch 文本。例如在正文的两段之间插入空行\n*** Begin Patch\n*** Update File: body\n@@\n 第一段\n+\n 第二段\n*** End Patch"),
  dryRun: z.boolean().optional().describe("仅预览 diff 不提交，默认 false"),
})

function diff(before: string, after: string) {
  const patch = createPatch("", before, after, undefined, undefined, {
    context: 1, headerOptions: OMIT_HEADERS, timeout: 300,
  })
  if (!patch) return "差异较大，已省略 diff。"
  return patch.length > 8_000 ? patch.slice(0, 8_000) + "\n… diff 已截断" : patch.replace(/\r?\n$/, "")
}

type Document = Awaited<ReturnType<typeof loadTarget>> & { updated: string }

export async function edit(input: z.infer<typeof editInput>, signal: AbortSignal) {
  // Validate all targets before writing. Repeated Update File blocks see earlier changes.
  const documents = new Map<string, Document>()
  for (const update of parsePatch(input.patch)) {
    let document = documents.get(update.name)
    if (!document) {
      const { repo, issue } = input
      const target = await loadTarget({ repo, issue, commentId: update.commentId }, signal)
      document = { ...target, updated: target.body }
      documents.set(update.name, document)
    }
    document.updated = applyUpdate(document.updated, update)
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
