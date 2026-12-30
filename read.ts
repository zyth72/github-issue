import { z } from "zod"
import { run } from "./command.ts"
import { issueFields, loadTarget, loadThread } from "./github.ts"
import { parseCommands, type Range, type ReadCommand, type Search } from "./read-commands.ts"

export const readInput = z.strictObject({
  ...issueFields,
  cmd: z.string().min(1).max(32_768).regex(/^[^\0]+$/).optional().describe(
    "默认 cat body。可用换行组合多条命令，例如 rg -n -C 5 '需求变更'\nsed -n '10,30p;80,120p' body\ncat comment/123 comment/456",
  ),
  page: z.int().positive().optional().describe("仅在返回结果提示有下一页时使用，保留原 cmd，页码从 1 开始"),
})

type Input = z.infer<typeof readInput>
type Doc = { name: string; lines: string[] }
type Block = { header: string; rows: Iterable<string> }

function splitLines(body: string) {
  if (!body) return []
  const lines = body.split(/\r\n?|\n/)
  if (lines.at(-1) === "") lines.pop()
  return lines
}

async function snapshot({ repo, issue }: Input, commands: ReadCommand[], signal: AbortSignal) {
  const names = new Set(commands.flatMap(c => c.targets))
  const [name] = names
  const docs = new Map<string, Doc>()
  if (names.size === 1 && name !== "comment/*") {
    const commentId = name === "body" ? undefined : Number(name.slice("comment/".length))
    const { url, body } = await loadTarget({ repo, issue, commentId }, signal)
    docs.set(name, { name, lines: splitLines(body) })
    return { url, docs }
  }

  const { url, documents } = await loadThread({ repo, issue }, signal)
  for (const { body, commentId } of documents) {
    const key = commentId ? "comment/" + commentId : "body"
    if (names.has(key) || (commentId && names.has("comment/*"))) {
      docs.set(key, { name: key, lines: splitLines(body) })
    }
  }
  for (const key of names) {
    if (key !== "comment/*" && !docs.has(key)) throw new Error("此 Issue 中找不到 " + key + "。")
  }
  return { url, docs }
}

function select(docs: Map<string, Doc>, targets: string[]) {
  const selected = new Set<Doc>()
  for (const name of new Set(targets)) {
    if (name === "comment/*") {
      for (const doc of docs.values()) if (doc.name !== "body") selected.add(doc)
    } else {
      selected.add(docs.get(name)!)
    }
  }
  return [...selected]
}

function* numbered(lines: string[], ranges: Range[]) {
  let previous = 0
  for (const [first, last] of ranges) {
    const start = Math.max(previous + 1, first === Infinity ? lines.length : first)
    for (let i = start; i <= Math.min(lines.length, last); i++) {
      yield i + "\t" + lines[i - 1]
      previous = i
    }
  }
  if (!previous) yield lines.length ? "（所选范围内没有内容）" : "（空）"
}

function printBlock(doc: Doc, ranges: Range[]): Block {
  return { header: doc.name + " · 共 " + doc.lines.length + " 行", rows: numbered(doc.lines, ranges) }
}

function* context(doc: Doc, hits: Set<number>, op: Search) {
  let previous = -1
  for (const hit of hits) {
    const start = Math.max(previous + 1, hit - op.before)
    const end = Math.min(doc.lines.length - 1, hit + op.after)
    for (let i = start; i <= end; i++) {
      const sep = hits.has(i) ? ":" : "-"
      yield doc.name + sep + (i + 1) + sep + " " + doc.lines[i]
    }
    previous = end
  }
}

async function search(docs: Doc[], op: Search, signal: AbortSignal): Promise<Block[]> {
  // Only pass patterns as data. All targets, options and output selection stay virtual.
  const args = ["--no-config", "--text", "--encoding=none", "--no-heading", "--no-filename",
    "--color=never", "--line-number"]
  if (op.fixed) args.push("--fixed-strings")
  if (op.ignoreCase) args.push("--ignore-case")
  for (const pattern of op.patterns) args.push("--regexp=" + pattern)
  args.push("--", "-")
  const source = docs.map(({ lines }) => lines.length ? lines.join("\n") + "\n" : "").join("")
  const output = await run("rg", args, signal, source)

  // Map only LF-delimited rg line numbers back to each document. Never parse the
  // original Markdown as output metadata or let context cross comment boundaries.
  const matches = output.matchAll(/(?:^|\n)(\d+):/g)
  let next = matches.next()
  let offset = 0
  const blocks: Block[] = []
  for (const doc of docs) {
    const hits = new Set<number>()
    while (!next.done && Number(next.value[1]) <= offset + doc.lines.length) {
      if (hits.size < op.maxCount) hits.add(Number(next.value[1]) - offset - 1)
      next = matches.next()
    }
    offset += doc.lines.length
    if (!hits.size) continue
    if (op.output === "matches") blocks.push({ header: "", rows: context(doc, hits, op) })
    else if (op.output === "names") blocks.push({ header: "", rows: [doc.name] })
    else blocks.push(printBlock(doc, op.output))
  }
  return blocks.length ? blocks : [{ header: "", rows: ["无匹配"] }]
}

const pageSize = 100_000

export async function read(input: Input, signal: AbortSignal) {
  const commands = parseCommands(input.cmd ?? "cat body")
  const { url, docs } = await snapshot(input, commands, signal)
  const wanted = input.page ?? 1
  let page = 1
  let size = 0
  const result: string[] = []
  for (const op of commands) {
    signal.throwIfAborted()
    const selected = select(docs, op.targets)
    let blocks: Block[]
    if (op.kind === "rg") blocks = await search(selected, op, signal)
    else if (op.kind === "list") blocks = selected.map(doc => ({ header: "", rows: [doc.name] }))
    else blocks = selected.map(doc => printBlock(doc, op.ranges))
    if (!blocks.length) blocks.push({ header: "", rows: ["（无评论）"] })

    const label = commands.length > 1 ? "$ " + op.label + "\n" : ""
    let prefix = label
    for (const { header, rows } of blocks) {
      const title = header ? header + "\n" : ""
      prefix += title
      for (const row of rows) {
        // Page between rows, repeating enough context to identify a continued block.
        if (size && size + prefix.length + row.length + 1 > pageSize) {
          if (page === wanted) {
            return [url + " · 第 " + page + " 页，保持命令不变并传 page=" + (page + 1) + " 继续", ...result].join("\n")
          }
          page++
          size = 0
          prefix = label + title
        }
        if (page === wanted) result.push(prefix + row)
        size += prefix.length + row.length + 1
        prefix = ""
      }
    }
  }
  if (page < wanted) throw new Error("页码超出范围，共 " + page + " 页。")
  return [url + (page > 1 ? " · 第 " + page + " 页（末页）" : ""), ...result].join("\n")
}
