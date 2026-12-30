import { z } from "zod"
import { run } from "./command.ts"
import { issueFields, loadTarget, loadThread, targetFields } from "./github.ts"

export const readInput = z.strictObject({
  ...targetFields,
  offset: z.int().positive().optional().describe("起始行号（从 1 开始），默认 1"),
  limit: z.int().positive().optional().describe("最多读取的行数，默认 200"),
})

export const rgInput = z.strictObject({
  ...issueFields,
  pattern: z.string().min(1).regex(/^[^\0\r\n]+$/).describe("单行 ripgrep 正则（不支持多行），配合 fixed: true 按字面量搜索"),
  fixed: z.boolean().optional().describe("按字面量而非正则搜索，默认 false"),
  ignoreCase: z.boolean().optional().describe("忽略大小写，默认 false"),
  context: z.int().min(0).max(20).optional().describe("命中行前后各显示几行，默认 0"),
  limit: z.int().min(1).max(500).optional().describe("整个 Issue 最多返回的命中行数，默认 30"),
})

function splitLines(body: string) {
  if (!body) return []
  const lines = body.split(/\r\n?|\n/)
  if (lines.at(-1) === "") lines.pop()
  return lines
}

export async function read(input: z.infer<typeof readInput>, signal: AbortSignal) {
  const { body, url } = await loadTarget(input, signal)
  const lines = splitLines(body)
  if (!lines.length) return url + "（空）"
  const start = (input.offset ?? 1) - 1
  if (start >= lines.length) throw new Error("起始行超出范围，共 " + lines.length + " 行。")
  const selected = lines.slice(start, start + (input.limit ?? 200))
  const header = url + " · " + (start + 1) + "–" + (start + selected.length) + "/" + lines.length
  return [header, ...selected.map((line, i) => (i + start + 1) + "\t" + line)].join("\n")
}

function excerpt(line: string, column: number) {
  if (line.length <= 500) return line
  const index = Buffer.from(line).subarray(0, column - 1).toString().length
  const start = Math.max(0, Math.min(index - 180, line.length - 500))
  return (start ? "…" : "") + line.slice(start, start + 500) + (start + 500 < line.length ? "…" : "")
}

export async function search(input: z.infer<typeof rgInput>, signal: AbortSignal) {
  const { pattern, limit = 30, context = 0 } = input
  const { url, documents } = await loadThread(input, signal)
  const sections = documents.map(doc => ({
    name: doc.commentId ? "comment/" + doc.commentId : "body",
    lines: splitLines(doc.body),
  }))
  const args = ["--no-config", "--text", "--no-heading", "--no-filename", "--color=never",
    "--line-number", "--column", "--max-count", String(limit + 1)]
  if (input.fixed) args.push("--fixed-strings")
  if (input.ignoreCase) args.push("--ignore-case")
  args.push("--regexp", pattern, "--", "-")

  const source = sections.map(({ lines }) => lines.length ? lines.join("\n") + "\n" : "").join("")
  const output = await run("rg", args, signal, source)
  const matches = new Map<number, number>()
  for (const line of output.split("\n")) {
    const match = /^(\d+):(\d+):/.exec(line)
    if (match) matches.set(Number(match[1]), Number(match[2]))
  }
  if (!matches.size) return url + " · 无匹配"

  let offset = 0
  let shown = 0
  let result = url
  const truncated = "\n… 已截断，可缩小搜索范围或用 read 读取附近行。"
  for (const { name, lines } of sections) {
    let previous = -1
    for (let i = 0; i < lines.length; i++) {
      if (!matches.has(offset + i + 1)) continue
      if (i > previous && shown === limit) return result + truncated
      const from = Math.max(0, i - context, previous + 1)
      const to = Math.min(lines.length - 1, i + context)
      for (let j = from; j <= to; j++) {
        const column = matches.get(offset + j + 1)
        if (column && shown === limit) return result + truncated
        if (column) shown++
        if (result.length > 16_000) return result + truncated
        const separator = column ? ":" : "-"
        result += "\n" + name + separator + (j + 1) + separator + " " + excerpt(lines[j], column ?? 1)
      }
      previous = to
    }
    offset += lines.length
  }
  return result
}
