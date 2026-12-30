import assert from "node:assert/strict"
import test from "node:test"
import { applyUpdate, parsePatch } from "../patch.ts"

function patch(body: string, changes: string) {
  const [update] = parsePatch("*** Begin Patch\n*** Update File: body\n" + changes + "\n*** End Patch")
  return applyUpdate(body, update)
}

test("单独的 + 插入空行，单独的 - 删除空行，保留 Markdown 和字面字符", () => {
  const original = "<details>\n第一段\n第二段\n</details>\n"
  const withSpace = patch(original, "@@\n 第一段\n+\n 第二段")
  assert.equal(withSpace, "<details>\n第一段\n\n第二段\n</details>\n")
  assert.equal(patch(withSpace, " 第一段\n-\n 第二段"), original)
  assert.equal(patch(original, "@@\n-第一段\n+$& $1 $' 😊  "), "<details>\n$& $1 $' 😊  \n第二段\n</details>\n")
})

test("纯新增追加到末尾，可填写空正文、补末尾换行或删光内容", () => {
  assert.equal(patch("", "@@\n+开头\n+\n+结尾"), "开头\n\n结尾\n")
  assert.equal(patch("开头\n结尾", "@@ 开头\n+\n+追加"), "开头\n结尾\n\n追加\n")
  assert.equal(patch("结尾", "@@\n 结尾"), "结尾\n")
  assert.equal(patch("结尾\n", "-结尾"), "")
  assert.equal(patch("原文\n", "+第一段\n@@\n 原文\n+第二段"), "原文\n第一段\n第二段\n")
})

test("多个 @@ 在同一原文中向后查找，同一位置的插入按补丁顺序保留", () => {
  assert.equal(patch("甲\n乙\n丙\n丁\n", "@@\n+尾\n@@\n 甲\n-乙\n+新乙\n@@\n 丙\n-丁\n+新丁\n@@\n+尾二"),
    "甲\n新乙\n丙\n新丁\n尾\n尾二\n")
  assert.throws(() => patch("甲\n乙", "-甲\n+新甲\n@@\n-新甲\n+丙"), /第 2 段.*未匹配/)
  assert.throws(() => patch("甲\n乙", " 乙\n@@\n-甲"), /第 2 段.*未匹配/)
})

test("重复行取第一个匹配，@@ 标题从定位行之后查找，End of File 仅匹配末尾", () => {
  const body = "## 前端\n- [ ] 测试\n## 后端\n- [ ] 测试\n"
  const change = "-- [ ] 测试\n+- [x] 测试"
  assert.equal(patch(body, change), "## 前端\n- [x] 测试\n## 后端\n- [ ] 测试\n")
  const last = "## 前端\n- [ ] 测试\n## 后端\n- [x] 测试\n"
  assert.equal(patch(body, "@@ ## 后端\n" + change), last)
  assert.equal(patch(body, change + "\n*** End of File"), last)
  assert.throws(() => patch(body, "@@ ## 后端\n-## 后端"), /未匹配/)
  assert.throws(() => patch(body, "@@ ## 未知\n+新增"), /未找到 @@/)
  assert.throws(() => patch(body, "-## 后端\n*** End of File"), /未匹配/)
})

test("先找完全匹配，再依次放宽行尾、两端空白和标点，保留上下文原样", () => {
  assert.equal(patch("x  \nx\n", "-x\n+y"), "x  \ny\n")
  assert.equal(patch("  x\nx  \n", "-x\n+y"), "  x\ny\n")
  assert.equal(patch("\u0085x\n", "-x\n+y"), "y\n")
  assert.throws(() => patch("\ufeffx\n", "-x\n+y"), /未匹配/)
  assert.equal(patch("“x”\n  \"x\"\n", '-"x"\n+y'), "“x”\ny\n")
  const heading = "  “引言”\u00a0—\u3000‘前言’  \r\n"
  assert.equal(patch(heading + "原文\n结尾\r", ' "引言" - \'前言\'\n-原文\n+新文\n 结尾'),
    heading + "新文\r\n结尾\r")
})

test("长段重复行遇到不匹配的末行时继续寻找重叠的候选位置", () => {
  const lines = "一\n".repeat(4_000)
  const context = " 一\n".repeat(2_000)
  assert.equal(patch(lines + "二\n", context + "-二\n+三"), lines + "三\n")
  assert.throws(() => patch(lines, context + "-二"), /未匹配/)
})

test("混合换行只给新增行和无换行的末行使用原文第一个换行符", () => {
  const original = "开始\r\n😀\nB\rC\r\nend  "
  assert.equal(patch(original, "@@\r\n 开始\r\n 😀\r\n-B\r\n+D\r\n+E\r\n C"),
    "开始\r\n😀\nD\r\nE\r\nC\r\nend  \r\n")
  assert.equal(patch("a\rb\r", "@@\n a\n+\n b"), "a\r\rb\r")
})

test("空行可作上下文，缺少末尾空行时按 Codex 行为重试", () => {
  assert.equal(patch("a\n\nb\n", " a\n\n-b\n+c"), "a\n\nc\n")
  assert.equal(patch("a\nb\n", "-b\n+c\n \n*** End of File"), "a\nc\n")
  assert.equal(patch("a\nb\n\n", "-b\n+c\n \n*** End of File"), "a\nc\n\n")
})

test("解析多个虚拟目标和带前缀的补丁标记文本", () => {
  const updates = parsePatch("*** Begin Patch\r\n*** Update File: body\r\n+*** End Patch\r\n*** Update File: comment/5000000001\r\n-原文\r\n+新文\r\n*** End Patch\r\n")
  assert.deepEqual(updates.map(u => [u.name, u.commentId]), [["body", undefined], ["comment/5000000001", 5000000001]])
  assert.equal(applyUpdate("", updates[0]), "*** End Patch\n")
  assert.equal(applyUpdate("原文", updates[1]), "新文\n")
})

test("拒绝缺失边界、空块、错误行前缀和非 Issue 目标", () => {
  for (const input of ["", "@@\n+内容", "*** Begin Patch\n*** End Patch", "*** Begin Patch\n*** Update File: body\n+内容"]) {
    assert.throws(() => parsePatch(input), /补丁/)
  }
  for (const changes of ["@@", "@@\n@@\n+内容", "@@\n裸行", "@@\n*** End of File", "+x\n*** End of File\n+y", "*** Move to: body\n+x"]) {
    assert.throws(() => patch("", changes), /补丁第/)
  }
  for (const header of [
    "*** Add File: body", "*** Delete File: comment/1", "*** Update File: ../body",
    "*** Update File: /etc/passwd", "*** Update File: ./body", "*** Update File: comment/0",
    "*** Update File: comment/-1", "*** Update File: comment/012", "*** Update File: comment/1/2",
    "*** Update File: comment/9007199254740992", "*** Update File: comment/1?name=2",
  ]) {
    assert.throws(() => parsePatch("*** Begin Patch\n" + header + "\n+x\n*** End Patch"), /补丁第/)
  }
})
