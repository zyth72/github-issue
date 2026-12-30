// Adapted from OpenAI Codex apply-patch (Copyright 2025 OpenAI, Apache-2.0).
// TypeScript port for in-memory Issue updates. See third_party/codex/{LICENSE,NOTICE}.

type Chunk = {
  anchor?: string
  before: string[]
  after: string[]
  context: [beforeIndex: number, afterIndex: number][]
  eof: boolean
}

type Update = { name: string; commentId?: number; chunks: Chunk[] }

// Rust's trim follows Unicode White_Space (includes U+0085, excludes U+FEFF).
function trimEnd(text: string) {
  let end = text.length
  while (end && /\p{White_Space}/u.test(text[end - 1])) end--
  return text.slice(0, end)
}

function trim(text: string) {
  return trimEnd(text).replace(/^\p{White_Space}+/u, "")
}

function newChunk(anchor?: string): Chunk {
  return { anchor, before: [], after: [], context: [], eof: false }
}

function requireContent(chunk: Chunk | undefined, where: string): asserts chunk is Chunk {
  if (!chunk || (!chunk.before.length && !chunk.after.length)) {
    throw new Error(where + "前的修改块为空，请提供上下文、添加行或删除行。")
  }
}

function parseTarget(name: string, line: number): Update {
  if (name === "body") return { name, chunks: [] }
  const commentId = Number(/^comment\/([1-9]\d*)$/.exec(name)?.[1])
  if (!Number.isSafeInteger(commentId)) {
    throw new Error("补丁第 " + line + " 行目标无效，只能填写 body 或 comment/<数字 ID>。")
  }
  return { name, commentId, chunks: [] }
}

export function parsePatch(patch: string): Update[] {
  let lines = trim(patch).split(/\r?\n/)
  if (["<<EOF", "<<'EOF'", '<<"EOF"'].includes(lines[0]) && lines.at(-1) === "EOF") {
    lines = lines.slice(1, -1)
  }
  if (trim(lines[0] ?? "") !== "*** Begin Patch" || trim(lines.at(-1) ?? "") !== "*** End Patch") {
    throw new Error("补丁必须以 *** Begin Patch 开始，以 *** End Patch 结束。")
  }

  const updates: Update[] = []
  let update: Update | undefined
  let chunk: Chunk | undefined
  const header = "*** Update File: "
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    const marker = update ? trimEnd(line) : trim(line)
    const where = "补丁第 " + (i + 1) + " 行"
    const end = i === lines.length - 1
    if (end || marker.startsWith(header)) {
      if (update) requireContent(chunk, where)
      if (end) break
      update = parseTarget(marker.slice(header.length), i + 1)
      updates.push(update)
      chunk = undefined
      continue
    }
    if (!update || (marker.startsWith("***") && marker !== "*** End of File")) {
      throw new Error(where + "仅支持 *** Update File: body 或 *** Update File: comment/<数字 ID>。")
    }
    if (marker === "@@" || marker.startsWith("@@ ")) {
      if (chunk) requireContent(chunk, where)
      chunk = newChunk(marker.slice(3) || undefined)
      update.chunks.push(chunk)
      continue
    }
    if (chunk?.eof) {
      if (!marker) continue
      throw new Error(where + "在 *** End of File 后需要用 @@ 开始下一段。")
    }
    if (marker === "*** End of File") {
      requireContent(chunk, where)
      chunk.eof = true
      continue
    }
    if (!chunk) {
      chunk = newChunk()
      update.chunks.push(chunk)
    }

    const text = line.slice(1)
    if (line.startsWith("+")) chunk.after.push(text)
    else if (line.startsWith("-")) chunk.before.push(text)
    else if (!line || line.startsWith(" ")) {
      chunk.context.push([chunk.before.length, chunk.after.length])
      chunk.before.push(text)
      chunk.after.push(text)
    } else {
      throw new Error(where + "应以空格（上下文）、+（新增）、-（删除）或 @@ 开头。")
    }
  }
  if (!updates.length) throw new Error("补丁缺少 *** Update File: body 或 comment/<数字 ID>。")
  return updates
}

function normalize(text: string) {
  return trim(text)
    .replace(/[\u2010-\u2015\u2212]/gu, "-")
    .replace(/[\u2018-\u201b]/gu, "'")
    .replace(/[\u201c-\u201f]/gu, '"')
    .replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/gu, " ")
}

// Search the entire remaining range at each precision before relaxing the match.
const passes = [(s: string) => s, trimEnd, trim, normalize]

function seek(lines: string[], pattern: string[], start: number, eof: boolean) {
  if (!pattern.length) return start
  const last = lines.length - pattern.length
  if (start > last) return -1
  for (const transform of passes) {
    const expected = pattern.map(transform)
    // KMP avoids rescanning long runs of repeated lines on a near miss.
    const prefix = new Uint32Array(expected.length)
    function advance(matched: number, line: string) {
      while (matched && expected[matched] !== line) matched = prefix[matched - 1]
      return expected[matched] === line ? matched + 1 : 0
    }
    for (let i = 1; i < expected.length; i++) {
      prefix[i] = advance(prefix[i - 1], expected[i])
    }
    let matched = 0
    for (let i = eof ? last : start; i < lines.length; i++) {
      matched = advance(matched, transform(lines[i]))
      if (matched === expected.length) return i + 1 - matched
    }
  }
  return -1
}

export function applyUpdate(body: string, update: Update) {
  const lines: string[] = []
  const endings: string[] = []
  for (const [raw, text, ending] of body.matchAll(/([^\r\n]*)(\r\n?|\n|$)/g)) {
    if (!raw) break
    lines.push(text)
    endings.push(ending)
  }
  const newline = endings[0] || "\n"
  const source = lines.map((text, i) => text + (endings[i] || newline))
  const changes: { start: number; count: number; text: string }[] = []
  let cursor = 0
  for (const [index, chunk] of update.chunks.entries()) {
    const where = update.name + " 第 " + (index + 1) + " 段"
    if (chunk.anchor !== undefined) {
      const anchor = seek(lines, [chunk.anchor], cursor, false)
      if (anchor < 0) throw new Error(where + "未找到 @@ 定位行，请用 read 核对原文。\n" + chunk.anchor.slice(0, 200))
      cursor = anchor + 1
    }
    let { before, after } = chunk
    // A pure addition appends, even when an @@ anchor was supplied.
    let start = before.length ? seek(lines, before, cursor, chunk.eof) : lines.length
    if (start < 0 && before.at(-1) === "") {
      // A trailing empty context line may stand for the final newline.
      before = before.slice(0, -1)
      if (after.at(-1) === "") after = after.slice(0, -1)
      start = seek(lines, before, cursor, chunk.eof)
    }
    if (start < 0) {
      const expected = chunk.before.slice(0, 3).join("\n").slice(0, 300)
      throw new Error(where + "未匹配到原文，请用 read 核对上下文和修改顺序。\n" + expected)
    }
    // Record only the changed spans. Original context retains its text and endings.
    let oldStart = 0
    let newStart = 0
    function record(oldEnd: number, newEnd: number) {
      if (oldEnd === oldStart && newEnd === newStart) return
      const text = after.slice(newStart, newEnd).map(line => line + newline).join("")
      changes.push({ start: start + oldStart, count: oldEnd - oldStart, text })
    }
    for (const [oldIndex, newIndex] of chunk.context) {
      if (oldIndex >= before.length || newIndex >= after.length) break
      record(oldIndex, newIndex)
      oldStart = oldIndex + 1
      newStart = newIndex + 1
    }
    record(before.length, after.length)
    if (chunk.before.length) cursor = start + before.length
  }

  let result = ""
  cursor = 0
  for (const { start, count, text } of changes.sort((a, b) => a.start - b.start)) {
    result += source.slice(cursor, start).join("") + text
    cursor = start + count
  }
  return result + source.slice(cursor).join("")
}
