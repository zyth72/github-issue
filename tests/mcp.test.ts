import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, chmodSync, mkdtempSync, rmSync, symlinkSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"

async function connect(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "github-issue-mcp-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  symlinkSync(process.execPath, join(dir, "node"))
  symlinkSync(execFileSync("which", ["rg"], { encoding: "utf8" }).trim(), join(dir, "rg"))
  copyFileSync(join(import.meta.dirname, "fake-gh.ts"), join(dir, "gh.ts"))
  chmodSync(join(dir, "gh.ts"), 0o700)
  symlinkSync("gh.ts", join(dir, "gh"))
  const log = join(dir, "writes.jsonl")
  writeFileSync(log, "")
  const client = new Client({ name: "test", version: "1.0.0" })
  t.after(async () => { await client.close() })
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dirname, "../server.ts")],
    env: { PATH: dir, HOME: dir, GH_CONFIG_DIR: dir },
    cwd: dir,
  }))
  async function call(tool: string, args: Record<string, unknown>, expectError = false) {
    const response = await client.callTool({
      name: "github-issue-" + tool, arguments: { issue: 7, repo: "demo/project", ...args },
    })
    if (!("content" in response)) throw new Error("缺少 MCP 工具结果")
    const item = response.content[0]
    assert.equal(item.type, "text")
    assert.equal(Boolean(response.isError), expectError, item.text)
    return item.text
  }
  const writes = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
  return { client, call, writes }
}

test("stdio 列出三个工具，正文和单条评论独立按行读取", async t => {
  const { client, call, writes } = await connect(t)
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["github-issue-edit", "github-issue-read", "github-issue-rg"])
  const body = await call("read", { offset: 2, limit: 1 })
  assert.match(body, /2\t第一行$/)
  assert.doesNotMatch(body, /标题|状态|修复/)
  const comment = await call("read", { commentId: 5000000001 })
  assert.match(comment, /#issuecomment-5000000001.*\n1\t待办\n2\t修复 a\+b\n3\t结束$/)
  assert.match(await call("read", { offset: 5 }, true), /4 行/)
  assert.deepEqual(writes(), [])
})

test("单个 Issue 的 rg 使用局部行号，限制上下文、总命中数并区分无匹配和错误", async t => {
  const { call } = await connect(t)
  const result = await call("rg", { pattern: "^待.$", context: 1 })
  assert.match(result, /body-3- 状态：计划\nbody:4: 待办\ncomment\/5000000001:1: 待办\ncomment\/5000000001-2- 修复/)
  assert.doesNotMatch(result, /另一条|结束/)
  assert.match(await call("rg", { pattern: "A+B", fixed: true, ignoreCase: true }), /5000000001:2:/)
  assert.match(await call("rg", { pattern: "a+b" }), /无匹配/)
  assert.match(await call("rg", { pattern: "结束", context: 1 }), /修复 a\+b\ncomment\/5000000001:3: 结束$/)
  const limited = await call("rg", { pattern: "待办", limit: 1 })
  assert.match(limited, /已截断/)
  assert.doesNotMatch(limited, /5000000001/)
  const unicode = await call("rg", { pattern: "特殊" })
  assert.match(unicode, /5000000003:1: 特殊/)
  assert.doesNotMatch(unicode, /body:2:/)
  assert.match(await call("rg", { pattern: "[" }, true), /rg/)
})

test("一批改动只 PATCH 一次，正文和评论分开写入，保留原始换行", async t => {
  const { call, writes } = await connect(t)
  const response = await call("edit", { edits: [
    { oldText: "状态：计划\n待办", newText: "状态：完成\n完成" },
    { oldText: "标题", newText: "标题二" },
  ] })
  assert.match(response, /\+# 标题二/)
  const text = "新内容 $&\n'quoted' $(hello)"
  await call("edit", { commentId: 5000000001, oldText: "修复 a+b", newText: text })
  assert.deepEqual(writes(), [
    { args: ["api", "--method", "PATCH", "repos/demo/project/issues/7", "--input", "-"],
      patch: { body: "# 标题二\r\n第一行\r\n状态：完成\r\n完成\r\n" } },
    { args: ["api", "--method", "PATCH", "repos/demo/project/issues/comments/5000000001", "--input", "-"],
      patch: { body: "待办\n" + text + "\n结束\n" } },
  ])
})

test("无效输入、错误归属、批量部分失败、预览和空操作都不写入", async t => {
  const { call, writes } = await connect(t)
  const pair = { oldText: "待办", newText: "完成" }
  for (const input of [
    { ...pair, repo: "../repo" }, { ...pair, issue: -1 }, { ...pair, commentId: 0 },
    { ...pair, commentID: 55 }, { ...pair, edits: [pair] }, { oldText: "待办" },
    { ...pair, commentId: 999 },
    { edits: [pair, { oldText: "不存在", newText: "x" }] },
    { edits: [pair, { oldText: "计划\n待办", newText: "x" }] },
  ]) await call("edit", input, true)
  assert.match(await call("edit", { ...pair, dryRun: true }), /预览/)
  const preview = await call("edit", { ...pair, newText: "待办  ", dryRun: true })
  assert.ok(preview.endsWith("+待办  "))
  assert.match(await call("edit", { ...pair, newText: "待办" }), /未提交/)
  assert.deepEqual(writes(), [])
})

test("写入回执错误时提示核实，不自动重试", async t => {
  const { call, writes } = await connect(t)
  const output = await call("edit", { oldText: "待办", newText: "模拟回执异常" }, true)
  assert.match(output, /无法确认写入结果/)
  assert.equal(writes().length, 1)
})
