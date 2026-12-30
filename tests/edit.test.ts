import assert from "node:assert/strict"
import test from "node:test"
import { editInput, replaceText } from "../edit.ts"

function apply(body: string, ...edits: [string, string][]) {
  return replaceText(body, edits.map(([oldText, newText], index) => ({ path: "body", oldText, newText, index })))
}

test("可用相邻原文在开头和中间插入，空 newText 删除，保留 Markdown 和字面字符", () => {
  const original = "<details>\n第一段\n第二段\n</details>"
  const inserted = apply(original, ["<details>", "# 标题\n<details>"], ["第一段\n第二段", "第一段\n\n第二段"])
  assert.equal(inserted, "# 标题\n<details>\n第一段\n\n第二段\n</details>")
  assert.equal(apply(inserted, ["# 标题\n", ""], ["\n\n", "\n"]), original)
  assert.equal(apply(original, ["第一段", "$& $1 $' 😊  "]), "<details>\n$& $1 $' 😊  \n第二段\n</details>")
  assert.equal(apply("全部\n", ["全部\n", ""]), "")
})

test("拒绝空 oldText 和空目标，空格、换行仍可作为原文", () => {
  for (const body of ["原文", ""]) {
    assert.throws(() => apply(body, ["", "新增"]), /oldText 不能为空/)
    assert.throws(() => apply(body, ["", ""]), /oldText 不能为空/)
  }
  assert.throws(() => apply("", ["原文", "新增"]), /目标为空/)
  assert.equal(apply("甲 乙\n丙", [" ", ""], ["\n", "\n\n"]), "甲乙\n\n丙")
})

test("用末尾原文追加，内容变化后仍跟随匹配位置，不自动增删换行", () => {
  assert.equal(apply("开头\n结尾", ["结尾", "结尾\n\n进展"]), "开头\n结尾\n\n进展")
  assert.equal(apply("结尾\n", ["结尾\n", "结尾\n进展\n"]), "结尾\n进展\n")
  assert.equal(apply("结尾\n其他内容", ["结尾", "结尾\n进展"]), "结尾\n进展\n其他内容")
  assert.throws(() => apply("结尾已改", ["原结尾", "原结尾\n进展"]), /未找到原文/)
  assert.throws(() => apply("结尾", ["结尾", "结尾\n一"], ["结尾", "结尾\n二"]), /重叠/)
})

test("各项基于同一原文匹配，允许乱序和相邻替换，拒绝依赖上一项结果", () => {
  assert.equal(apply("甲乙丙", ["丙", "尾"], ["甲", "丙"], ["乙", ""]), "丙尾")
  assert.throws(() => apply("甲乙", ["甲", "丙"], ["丙", "丁"]), /edits\[1\].*未找到原文/)
  assert.throws(() => apply("甲", ["甲", "甲\n新增"], ["新增", "改写"]), /未找到原文/)
  assert.throws(() => apply("甲乙丙", ["乙丙", "新"], ["甲乙", "另"]), /重叠/)
  assert.throws(() => apply("甲乙丙", ["甲乙丙", "新"], ["乙", "另"]), /重叠/)
  assert.throws(() => apply("甲", ["甲", "新"], ["甲", "另"]), /重叠/)
})

test("重复时返回候选行和上下文，补上标题可只修改后端任务", () => {
  const todo = "- [ ] 测试"
  const done = "- [x] 测试"
  const body = "## 前端\r\n" + todo + "\r\n## 后端\r\n" + todo
  assert.throws(() => apply(body, [todo, done]), /匹配到 2 处.*更多上下文。\n第 2 行.*前端.*\n第 4 行.*后端/)
  assert.throws(() => apply(body.replaceAll("\r\n", "\n\n"), [todo, done]), /第 3 行.*前端.*\n第 7 行.*后端/)
  assert.equal(apply(body, ["## 后端\n" + todo, "## 后端\n" + done]), "## 前端\r\n" + todo + "\r\n## 后端\r\n" + done)
  assert.equal(apply(todo + "\n" + todo, [todo + "\n" + todo, todo + "\n" + done]), todo + "\n" + done)
})

test("重叠的候选也算重复，同一行可区分列号，重复过多只给有限提示", () => {
  assert.throws(() => apply("aaa", ["aa", "x"]), /匹配到 2 处.*\n第 1 行第 1 列.*\n第 1 行第 2 列/)
  assert.throws(() => apply("🙂待办，待办", ["待办", "已办"]), /第 1 行第 2 列.*\n第 1 行第 5 列/)
  assert.throws(() => apply("行\n行\n行", ["行\n行", "改"]), /匹配到 2 处/)
  assert.throws(() => apply("一".repeat(60_000), ["一", "改"]), (err: Error) => {
    assert.match(err.message, /仅列前 5 处/)
    assert.equal(err.message.split("\n").length, 6)
    return err.message.length < 1_000
  })
})

test("只统一换行来匹配，保留其他空白、标点、缩进和末行", () => {
  const original = "开始\n😀\r\nB\r\nC\r\nend  "
  assert.equal(apply(original, ["B\nC", "D\nE"], ["开始", "一"]), "一\n😀\r\nD\r\nE\r\nend  ")
  assert.equal(apply(original, ["开始\n😀\nB", "开始\n😀\nB"]), original)
  assert.equal(apply("a\rb\nc", ["b", ""]), "a\r\n\nc")
  assert.equal(apply("a\rb\r", ["a\nb", "a\n\nb"]), "a\r\rb\r")
  assert.equal(apply("a\r\nb", ["b", "b\n追加"]), "a\r\nb\r\n追加")
  assert.equal(apply("a\nb", ["a\r\nb", "c\r\nd"]), "c\nd")
  assert.equal(apply("  x  \n", ["x", "y"]), "  y  \n")
  assert.throws(() => apply("x  \ny", ["x\ny", "改"]), /未找到原文/)
  assert.throws(() => apply("“标题”", ['"标题"', "改"]), /未找到原文/)
})

test("只接受 body 和安全的正整数评论 ID", () => {
  const check = (path: string) => editInput.safeParse({ issue: 7, edits: [{ path, oldText: "旧", newText: "新" }] }).success
  for (const path of ["body", "comment/5000000001", "comment/9007199254740991"]) assert.ok(check(path), path)
  for (const path of [
    "", "../body", "/etc/passwd", "./body", "comment/0", "comment/-1", "comment/012", "comment/1/2",
    "comment/9007199254740992", "comment/1?name=2", "body\n", "comment/12\n",
  ]) assert.equal(check(path), false, path)
})
