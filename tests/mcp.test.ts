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
  const requests = join(dir, "calls.jsonl")
  writeFileSync(requests, "")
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
    assert.equal(response.content.length, 1)
    const item = response.content[0]
    assert.equal(item.type, "text")
    assert.equal(Boolean(response.isError), expectError, item.text)
    return item.text
  }
  const entries = (path: string) => readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
  return { client, call, writes: () => entries(log), calls: () => entries(requests) as string[][] }
}

test("stdio 列出三个工具，正文和单条评论独立按行读取", async t => {
  const { client, call, writes } = await connect(t)
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["github-issue-edit", "github-issue-read", "github-issue-rg"])
  const edit = tools.find(tool => tool.name === "github-issue-edit")!
  assert.deepEqual(Object.keys(edit.inputSchema.properties!).sort(), ["dryRun", "issue", "patch", "repo"])
  assert.deepEqual(edit.inputSchema.required?.sort(), ["issue", "patch"])
  assert.match(client.getInstructions()!, /优先用 github-issue-edit/)
  assert.match(edit.description!, /^修改 GitHub Issue 正文或已有评论时，优先使用本工具。/)
  assert.match(edit.description!, /apply_patch/)
  assert.equal(client.getServerVersion()?.version, "2.0.0")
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

function patch(...lines: string[]) {
  return ["*** Begin Patch", ...lines, "*** End Patch"].join("\n")
}

const body = "*** Update File: body"
const comment = "*** Update File: comment/5000000001"
const other = "*** Update File: comment/5000000002"

test("同一目标的多段修改和重复 Update File 在内存中依次完成，只读写一次并返回最终 diff", async t => {
  const { call, calls, writes } = await connect(t)
  const response = await call("edit", { patch: patch(
    body, "@@", "-# 标题", "+# 标题二", "@@", " 第一行", "+", "-状态：计划", "+状态：进行中",
    body, "@@ # 标题二", "-状态：进行中", "+状态：完成", "-待办",
  ) })
  assert.match(response, /\+# 标题二/)
  assert.match(response, /\+状态：完成/)
  assert.doesNotMatch(response, /进行中/)
  assert.deepEqual(calls(), [
    ["issue", "view", "7", "--json", "url,body", "--repo", "demo/project"],
    ["api", "--method", "PATCH", "repos/demo/project/issues/7", "--input", "-"],
  ])
  assert.deepEqual(writes(), [
    { args: calls()[1], patch: { body: "# 标题二\r\n第一行\r\n\r\n状态：完成\r\n" } },
  ])
})

test("正文和既有评论一起校验，各写入一次，合并返回结果", async t => {
  const { call, calls, writes } = await connect(t)
  const text = "新内容 $&\n'quoted' $(hello)"
  const response = await call("edit", { patch: patch(
    body, "@@", "-待办", "+完成",
    comment, "@@", "-修复 a+b", "+新内容 $&", "+'quoted' $(hello)",
    other, "@@", "-另一条", "+其他",
  ) })
  assert.deepEqual(calls().map(args => args[1]), ["view", "repos/demo/project/issues/comments/5000000001",
    "repos/demo/project/issues/comments/5000000002", "--method", "--method", "--method"])
  assert.deepEqual(writes(), [
    { args: ["api", "--method", "PATCH", "repos/demo/project/issues/7", "--input", "-"],
      patch: { body: "# 标题\r\n第一行\r\n状态：计划\r\n完成\r\n" } },
    { args: ["api", "--method", "PATCH", "repos/demo/project/issues/comments/5000000001", "--input", "-"],
      patch: { body: "待办\n" + text + "\n结束\n" } },
    { args: ["api", "--method", "PATCH", "repos/demo/project/issues/comments/5000000002", "--input", "-"],
      patch: { body: "其他\n结尾\n" } },
  ])
  assert.equal(response.match(/已提交/g)?.length, 3)
  assert.match(response, /#issuecomment-5000000001/)
  assert.match(response, /#issuecomment-5000000002/)
})

test("旧参数、无效目标和语法错误在任何 GitHub 请求前拒绝", async t => {
  const { call, calls } = await connect(t)
  const valid = { patch: patch(body, "@@", "-待办", "+完成") }
  const legacy = { oldText: "待办", newText: "完成" }
  for (const input of [
    legacy, { edits: [legacy] }, { ...valid, ...legacy }, { ...valid, edits: [legacy] },
    { ...valid, commentId: 5000000001 }, { ...valid, repo: "../repo" }, { ...valid, issue: -1 },
    { patch: patch(body, "@@", "+添加", "*** Update File: ../other", "+无效") },
    { patch: patch(body, "+添加", "*** Delete File: comment/5000000001") },
    { patch: patch(body, "+添加", comment, "@@") },
  ]) await call("edit", input, true)
  assert.deepEqual(calls(), [])
})

test("跨 Issue 评论、后续目标或同一目标后段不匹配均不写入", async t => {
  const { call, writes } = await connect(t)
  const first = [body, "@@", "-待办", "+完成"]
  assert.match(await call("edit", { patch: patch(...first, "*** Update File: comment/999", "-待办") }, true), /不属于/)
  assert.match(await call("edit", { patch: patch(...first, comment, "@@", "-不存在") }, true), /comment\/5000000001.*未匹配/)
  assert.match(await call("edit", { patch: patch(...first, "@@", "-不存在") }, true), /body 第 2 段/)
  assert.deepEqual(writes(), [])
})

test("预览保留尾空格，跳过无变化目标和多块相互抵消的编辑", async t => {
  const { call, writes } = await connect(t)
  const preview = await call("edit", { patch: patch(body, "@@", "+", "+进展", comment, "-待办", "+待办  "), dryRun: true })
  assert.equal(preview.match(/预览，未提交/g)?.length, 2)
  assert.match(preview, /\+待办  \n/)
  assert.match(await call("edit", { patch: patch(body, "-待办", "+完成", body, "-完成", "+待办") }), /内容无变化/)
  assert.match(await call("edit", { patch: patch(comment, " 待办") }), /内容无变化/)
  assert.deepEqual(writes(), [])
})

test("写入回执错误时说明已提交的目标，停止后续写入且不自动重试", async t => {
  const { call, writes } = await connect(t)
  const output = await call("edit", { patch: patch(
    body, "+追加正文", comment, "+模拟回执异常", other, "+不应写入",
  ) }, true)
  assert.match(output, /已提交 body/)
  assert.match(output, /#issuecomment-5000000001.*无法确认写入结果.*后续目标未写入/)
  assert.equal(writes().length, 2)
})
