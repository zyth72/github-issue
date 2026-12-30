import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { copyFileSync, chmodSync, mkdtempSync, rmSync, symlinkSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import pkg from "../package.json" with { type: "json" }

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
  const thread = (data: unknown) => writeFileSync(join(dir, "thread.json"), JSON.stringify(data))
  return { client, call, thread, writes: () => entries(log), calls: () => entries(requests) as string[][] }
}

const url = "https://github.com/demo/project/issues/7"
const viewThread = ["issue", "view", "7", "--json", "url,body,comments", "--repo", "demo/project"]

test("stdio 只提供 read 和 edit，声明批量读取和优先编辑", async t => {
  const { client } = await connect(t)
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["github-issue-edit", "github-issue-read"])
  const read = tools.find(tool => tool.name === "github-issue-read")!
  assert.deepEqual(Object.keys(read.inputSchema.properties!).sort(), ["cmd", "issue", "page", "repo"])
  assert.deepEqual(read.inputSchema.required, ["issue"])
  assert.equal(read.annotations?.readOnlyHint, true)
  assert.match(read.description!, /cat body comment\/\*/)
  assert.match(read.description!, /rg -l .*xargs cat/)
  assert.match(client.getInstructions()!, /优先用 github-issue-read/)
  assert.doesNotMatch(client.getInstructions()!, /github-issue-rg/)
  const edit = tools.find(tool => tool.name === "github-issue-edit")!
  assert.deepEqual(Object.keys(edit.inputSchema.properties!).sort(), ["dryRun", "issue", "patch", "repo"])
  assert.deepEqual(edit.inputSchema.required?.sort(), ["issue", "patch"])
  assert.match(client.getInstructions()!, /优先用 github-issue-edit/)
  assert.match(edit.description!, /^修改 GitHub Issue 正文或已有评论时，优先使用本工具。/)
  assert.match(edit.description!, /apply_patch/)
  assert.equal(client.getServerVersion()?.version, pkg.version)
})

test("省略 cmd 读取整个正文，单目标批量查询只加载一次该目标", async t => {
  const { call, calls, writes } = await connect(t)
  assert.equal(await call("read", {}), url + "\nbody · 共 4 行\n1\t# 标题\n2\t第一行\n3\t状态：计划\n4\t待办")
  const partial = await call("read", { cmd: "sed -n '2p' body" })
  assert.match(partial, /2\t第一行$/)
  assert.doesNotMatch(partial, /标题|状态|修复/)
  const comment = await call("read", { cmd: "cat comment/5000000001; rg -Fi A+B comment/5000000001" })
  assert.match(comment, /#issuecomment-5000000001\n/)
  assert.match(comment, /1\t待办\n2\t修复 a\+b\n3\t结束\n/)
  assert.match(comment, /comment\/5000000001:2: 修复 a\+b$/)
  const viewBody = ["issue", "view", "7", "--json", "url,body", "--repo", "demo/project"]
  assert.deepEqual(calls(), [viewBody, viewBody, ["api", "repos/demo/project/issues/comments/5000000001"]])
  assert.deepEqual(writes(), [])
})

test("一次加载完成搜索、正文多段和多条评论读取，按指定顺序合并", async t => {
  const { call, calls, writes } = await connect(t)
  const cmd = "rg -n -C 1 '^待.$'\r\nsed -n '1p;3,4p' body\ncat comment/5000000002 comment/5000000001"
  const result = await call("read", { cmd })
  assert.match(result, /body-3- 状态：计划\nbody:4: 待办\ncomment\/5000000001:1: 待办\ncomment\/5000000001-2- 修复/)
  assert.match(result, /1\t# 标题\n3\t状态：计划\n4\t待办\n\$ cat/)
  assert.match(result, /1\t另一条\n2\t结尾\ncomment\/5000000001 · 共 3 行\n1\t待办\n2\t修复 a\+b\n3\t结束$/)
  assert.doesNotMatch(result, /第一行|特殊/)
  assert.deepEqual(calls(), [viewThread])
  assert.deepEqual(writes(), [])
})

test("rg 正则、字面量、局部上下文、每目标命中数和无匹配", async t => {
  const { call } = await connect(t)
  const rg = (args: string) => call("read", { cmd: "rg " + args })
  assert.match(await rg("-iF 'A+B'"), /5000000001:2:/)
  assert.match(await rg("a+b"), /无匹配/)
  const ending = await rg("-C1 结束")
  assert.match(ending, /修复 a\+b\ncomment\/5000000001:3: 结束$/)
  assert.doesNotMatch(ending, /待办|另一条/)
  const limited = await rg("-m 1 . body comment/5000000001")
  assert.equal(limited, url + "\nbody:1: # 标题\ncomment/5000000001:1: 待办")
  const overlap = await rg("-B1 -A2 -e 待办 -e 结束 comment/5000000001")
  assert.equal(overlap.split("\n").length, 4)
  assert.match(overlap, /:1: 待办\ncomment\/5000000001-2- 修复 a\+b\ncomment\/5000000001:3: 结束/)
  const unicode = await rg("特殊")
  assert.match(unicode, /5000000003:1: 特殊/)
  assert.doesNotMatch(unicode, /body:2:/)
  assert.match(await call("read", { cmd: "rg '['" }, true), /rg/)
})

test("rg -l 可直接读命中的整条评论或每条评论的选定范围", async t => {
  const { call, calls, writes } = await connect(t)
  const search = "rg -l '待办|结束|另一条' comment/*"
  assert.equal(await call("read", { cmd: search }), url + "\ncomment/5000000001\ncomment/5000000002")
  const matched = await call("read", { cmd: search + " | xargs cat" })
  assert.match(matched, /1\t待办\n2\t修复 a\+b\n3\t结束\ncomment\/5000000002 · 共 2 行\n1\t另一条\n2\t结尾$/)
  assert.doesNotMatch(matched, /body|特殊/)
  const ends = await call("read", { cmd: search + " | xargs sed -n '1p;$p'" })
  assert.match(ends, /1\t待办\n3\t结束/)
  assert.match(ends, /1\t另一条\n2\t结尾$/)
  assert.doesNotMatch(ends, /修复/)
  assert.equal(await call("read", { cmd: "rg -l 未知 | xargs cat" }), url + "\n无匹配")
  assert.deepEqual(calls(), Array(4).fill(viewThread))
  assert.deepEqual(writes(), [])
})

test("120 条评论一次读完，rg --files 包含空目标，跨过前 100 条仍能定位", async t => {
  const { call, calls, thread, writes } = await connect(t)
  const comments = Array.from({ length: 120 }, (_, i) => ({
    url: url + "#issuecomment-" + (i + 1),
    body: i === 0 ? "" : i === 119 ? "末条\n- [ ] 复核" : "内容 " + (i + 1) + "\n下一行",
  }))
  thread({ url, body: "正文\n".repeat(300), comments })
  const files = await call("read", { cmd: "rg --files" })
  assert.deepEqual(files.split("\n"), [url, "body", ...comments.map((_, i) => "comment/" + (i + 1))])
  const full = await call("read", { cmd: "cat body comment/*" })
  assert.match(full, /300\t正文\ncomment\/1 · 共 0 行\n（空）/)
  assert.equal(full.match(/^comment\/\d+ · /gm)?.length, 120)
  assert.match(full, /comment\/120 · 共 2 行\n1\t末条\n2\t- \[ \] 复核$/)
  const result = await call("read", { cmd: "rg -lF -- '- [ ]' comment/* | xargs cat" })
  assert.equal(result, url + "\ncomment/120 · 共 2 行\n1\t末条\n2\t- [ ] 复核")
  assert.deepEqual(calls(), Array(3).fill(viewThread))
  assert.deepEqual(writes(), [])
})

test("通配符按讨论顺序展开，保留空目标、空行、特殊字符和末行", async t => {
  const { call, calls, thread } = await connect(t)
  const c = (id: number, body: string | null) => ({ url: url + "#issuecomment-" + id, body })
  thread({ url, body: null, comments: [
    c(12, "首行\r\n\r\n第二段  \r第三段"), c(24, ""), c(35, "<details>\n\n🙂 ; | $(cmd)\n"),
  ] })
  const all = await call("read", { cmd: "cat body comment/* comment/24" })
  assert.equal(all, [
    url, "body · 共 0 行", "（空）", "comment/12 · 共 4 行", "1\t首行", "2\t", "3\t第二段  ", "4\t第三段",
    "comment/24 · 共 0 行", "（空）", "comment/35 · 共 3 行", "1\t<details>", "2\t", "3\t🙂 ; | $(cmd)",
  ].join("\n"))
  const ranges = await call("read", { cmd: "sed -n '3,$p;2,3p;30p' comment/*" })
  assert.match(ranges, /2\t\n3\t第二段  \n4\t第三段/)
  assert.doesNotMatch(ranges, /首行|<details>/)
  const blanks = await call("read", { cmd: "rg '^$' comment/*" })
  assert.equal(blanks, url + "\ncomment/12:2: \ncomment/35:2: ")
  const literal = await call("read", { cmd: "rg -F '🙂 ; | $(cmd)' comment/*" })
  assert.equal(literal, url + "\ncomment/35:3: 🙂 ; | $(cmd)")
  thread({ url, body: "正文", comments: [] })
  assert.equal(await call("read", { cmd: "cat comment/*" }), url + "\n（无评论）")
  assert.deepEqual(calls(), Array(5).fill(viewThread))
})

test("大讨论分页时不拆行，跨页重复目标名，无遗漏和重复", async t => {
  const { call, calls, thread } = await connect(t)
  const first = "前".repeat(55_000)
  const last = "后".repeat(50_000)
  thread({ url, body: first, comments: [
    { url: url + "#issuecomment-1", body: "" },
    { url: url + "#issuecomment-2", body: "开始\n" + last + "\n结束" },
    { url: url + "#issuecomment-3", body: null },
  ] })
  const cmd = "cat body comment/*"
  const one = await call("read", { cmd })
  const two = await call("read", { cmd, page: 2 })
  assert.match(one, /page=2/)
  assert.ok(one.endsWith("1\t" + first + "\ncomment/1 · 共 0 行\n（空）\ncomment/2 · 共 3 行\n1\t开始"))
  assert.equal(two.split("\n").slice(1).join("\n"), "comment/2 · 共 3 行\n2\t" + last + "\n3\t结束\ncomment/3 · 共 0 行\n（空）")
  assert.match(await call("read", { cmd, page: 3 }, true), /共 2 页/)
  assert.deepEqual(calls(), Array(3).fill(viewThread))
})

test("批量读取整体验证目标，拒绝缺失或混入其他仓库、Issue 的评论", async t => {
  const { call, calls, thread, writes } = await connect(t)
  assert.match(await call("read", { cmd: "cat comment/999" }, true), /不属于/)
  assert.match(await call("read", { cmd: "cat body comment/999" }, true), /找不到 comment\/999/)
  for (const foreign of [url.replace("demo", "other"), url.replace("7", "8")]) {
    thread({ url, body: "正文", comments: [{ url: foreign + "#issuecomment-1", body: "外部评论" }] })
    assert.match(await call("read", { cmd: "rg .\ncat comment/*" }, true), /不属于/)
  }
  assert.equal(calls().length, 4)
  assert.deepEqual(writes(), [])
})

test("旧读取参数、任意路径、Shell 语法、危险选项和多行中的坏命令在加载前拒绝", async t => {
  const { call, calls, writes } = await connect(t)
  for (const args of [
    { offset: 1 }, { limit: 2 }, { commentId: 42 }, { pattern: "x" }, { page: 0 },
    { repo: "../project" }, { issue: 0 }, { cmd: 42 },
  ]) await call("read", args, true)
  for (const cmd of [
    " ", "cat", "cat ./body", "cat /etc/passwd", "cat comment/../body", "cat comment/0", "cat comment/012",
    "cat comment/9007199254740992", "cat body\nls", "cat body && echo hi", "cat body > outside",
    "cat body; gh issue view 1", "cat body | xargs cat", "cat $(whoami)", "cat body\0comment/1",
    "rg --pre sh foo", "rg -f a", "rg --files .", "rg foo /tmp", "rg -m 0 txt", "rg -l txt | xargs cat body",
    "rg -l . | xargs sh", "rg -l . | xargs cat | xargs cat", "rg '[", "rg -C -1 x", "rg -l x | sed -n '1p'",
    "sed -i 1d body", "sed -n '1w file' body", "sed -n 'e echo hi' body", "sed -n '2,1p' body",
    "sed -n '1p;0p' body", "sed -n '1p;2p' /etc/passwd", "cat body\n".repeat(65),
  ]) await call("read", { cmd }, true)
  assert.deepEqual(calls(), [])
  assert.deepEqual(writes(), [])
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
