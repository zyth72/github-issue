import assert from "node:assert/strict"
import test from "node:test"
import { replaceText } from "../edit.ts"

test("批量编辑基于同一原文，替换文本按字面量保留", () => {
  assert.equal(replaceText("abc / xyz", [
    { oldText: "xyz", newText: "$& $1 $' 😊" },
    { oldText: "abc", newText: "xyz" },
  ]), "xyz / $& $1 $' 😊")
})

test("只调整替换范围内的换行，完整保留其他部分和末尾空白", () => {
  const original = "开始\n😀\r\nB\r\nC\r\nend  \n"
  const edits = [{ oldText: "B\nC", newText: "D\nE" }, { oldText: "开始", newText: "一" }]
  assert.equal(replaceText(original, edits), "一\n😀\r\nD\r\nE\r\nend  \n")
})

test("拒绝重复、缺失、相交原文，含自身重叠的匹配", () => {
  const edit = (oldText: string) => ({ oldText, newText: "x" })
  assert.throws(() => replaceText("aaa", [edit("aa")]), /多次/)
  assert.throws(() => replaceText("abc", [edit("ab"), edit("bc")]), /重叠/)
  assert.throws(() => replaceText("abc", [edit("z")]), /未找到/)
  assert.throws(() => replaceText("abc", [edit("")]), /为空/)
  assert.equal(replaceText("", [edit("")]), "x")
})
