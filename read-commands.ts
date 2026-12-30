import { parseArgs } from "node:util"

export type Range = [first: number, last: number]
export type Search = {
  kind: "rg"
  patterns: string[]
  fixed: boolean
  ignoreCase: boolean
  before: number
  after: number
  maxCount: number
  output: "matches" | "names" | Range[]
}
export type ReadCommand = { targets: string[]; label: string } & (
  | { kind: "print"; ranges: Range[] }
  | { kind: "list" }
  | Search
)

// Tokenize the small read-only language. Nothing here is evaluated by a shell.
// Keep quoted separators (e.g. rg 'a|b' and sed -n '1p;3p') inside their word.
function* tokenize(line: string) {
  let stages: string[][] = [[]]
  let quote = ""
  let word: string | undefined
  let start = 0
  function flush() {
    if (word !== undefined) stages.at(-1)!.push(word)
    word = undefined
  }
  for (let i = 0; i <= line.length; i++) {
    const c = line[i]
    if (c === undefined && quote) throw new Error("引号未闭合。")
    if (c === "\\" && quote !== "'") {
      const next = line[++i]
      if (!next) throw new Error("行末的反斜杠缺少后续字符。")
      const escaped = quote ? /["\\]/.test(next) : /[\s'"\\;|&<>()]/.test(next)
      word = (word ?? "") + (escaped ? next : "\\" + next)
    } else if (quote) {
      if (quote === c) quote = ""
      else word += c
    } else if (c === "'" || c === '"') {
      quote = c
      word ??= ""
    } else if (c === undefined || c === ";") {
      flush()
      if (stages.length > 1 || stages[0].length) yield { stages, label: line.slice(start, i).trim() }
      stages = [[]]
      start = i + 1
    } else if (c === "|") {
      flush()
      stages.push([])
    } else if (/\s/.test(c)) {
      flush()
    } else if (/[&<>()\x60]/.test(c)) {
      throw new Error("不支持 Shell 表达式。含特殊字符的搜索词请加单引号。")
    } else {
      word = (word ?? "") + c
    }
  }
}

function integer(text: string, min: number) {
  const n = Number(text)
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < min) {
    throw new Error("需要不小于 " + min + " 的整数。")
  }
  return n
}

function parsePrint([name, ...args]: string[]) {
  const ranges: Range[] = []
  if (name === "cat") {
    if (args[0] === "-n") args.shift()
    ranges.push([1, Infinity])
  } else if (name === "sed") {
    if (args.shift() !== "-n") throw new Error("仅支持 sed -n '1,10p;20p' body 这样的行号选择。")
    const script = args.shift() ?? ""
    for (const part of script.split(";")) {
      const match = /^(\$|\d+)(?:\s*,\s*(\$|\d+))?\s*p$/.exec(part.trim())
      if (!match) throw new Error("sed 只支持行号、$ 和 p，例如 sed -n '1,5p;10,$p' body。")
      const first = match[1] === "$" ? Infinity : integer(match[1], 1)
      const last = !match[2] ? first : match[2] === "$" ? Infinity : integer(match[2], 1)
      if (last < first) throw new Error("sed 的结束行不能小于起始行。")
      ranges.push([first, last])
    }
    ranges.sort((a, b) => a[0] - b[0])
  } else {
    throw new Error("仅支持 rg、sed -n 和 cat。")
  }
  return { kind: "print" as const, targets: args, ranges }
}

function parseSearch(args: string[], pipe?: string[]) {
  if (args[0] === "--files" && !pipe) {
    return { kind: "list" as const, targets: args.length > 1 ? args.slice(1) : ["body", "comment/*"] }
  }
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      "line-number": { type: "boolean", short: "n" },
      "ignore-case": { type: "boolean", short: "i" },
      "fixed-strings": { type: "boolean", short: "F" },
      "files-with-matches": { type: "boolean", short: "l" },
      "max-count": { type: "string", short: "m" },
      context: { type: "string", short: "C" },
      "before-context": { type: "string", short: "B" },
      "after-context": { type: "string", short: "A" },
      regexp: { type: "string", short: "e", multiple: true },
    },
  })
  const patterns = values.regexp ?? [positionals.shift() ?? ""]
  if (patterns.some(p => !p)) throw new Error("rg 需要非空的单行搜索词，例如 rg -n -C 3 '关键词'。")
  let output: Search["output"] = values["files-with-matches"] ? "names" : "matches"
  if (pipe) {
    if (output !== "names" || pipe[0] !== "xargs") {
      throw new Error("仅支持 rg -l … | xargs cat 或 rg -l … | xargs sed -n '1,10p'。")
    }
    const print = parsePrint(pipe.slice(1))
    if (print.targets.length) throw new Error("xargs 的目标由 rg -l 提供，请移除额外目标。")
    output = print.ranges
  }
  const context = integer(values.context ?? "0", 0)
  return {
    kind: "rg" as const, patterns, output,
    fixed: values["fixed-strings"] ?? false,
    ignoreCase: values["ignore-case"] ?? false,
    before: values["before-context"] === undefined ? context : integer(values["before-context"], 0),
    after: values["after-context"] === undefined ? context : integer(values["after-context"], 0),
    maxCount: values["max-count"] === undefined ? Infinity : integer(values["max-count"], 1),
    targets: positionals.length ? positionals : ["body", "comment/*"],
  }
}

export function parseCommands(cmd: string): ReadCommand[] {
  const commands: ReadCommand[] = []
  for (const [index, line] of cmd.split(/\r\n?|\n/).entries()) {
    try {
      for (const { stages, label } of tokenize(line)) {
        const [[name, ...args], pipe] = stages
        if (stages.length > 2 || (pipe && name !== "rg")) throw new Error("管道只支持 rg -l … | xargs cat 或 sed -n。")
        const op = name === "rg" ? parseSearch(args, pipe) : parsePrint(stages[0])
        if (!op.targets.length) throw new Error("请指定 body、comment/<数字 ID> 或 comment/*。")
        for (const target of op.targets) {
          if (target === "body" || target === "comment/*") continue
          if (!Number.isSafeInteger(Number(/^comment\/([1-9]\d*)$/.exec(target)?.[1]))) {
            throw new Error("目标无效，只能填写 body、comment/<数字 ID> 或 comment/*。")
          }
        }
        commands.push({ ...op, label })
        if (commands.length > 64) throw new Error("一次最多执行 64 条读取命令。")
      }
    } catch (error) {
      throw new Error("cmd 第 " + (index + 1) + " 行：" + (error instanceof Error ? error.message : String(error)))
    }
  }
  if (!commands.length) throw new Error("缺少读取命令，例如 cat body comment/*。")
  return commands
}
