import assert from "node:assert/strict"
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
    env: { PATH: dir, HOME: dir, GH_CONFIG_DIR: dir, ISSUE_TEST_HOST_ONLY: "not-in-shell" },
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
const t2 = "2026-02-02T00:00:00Z"
const commentDoc = (id: number, body: string | null) => ({ url: url + "#issuecomment-" + id, body })
const fetches = (calls: string[][]) => calls.filter(args => args[1] === "graphql").map(args =>
  /\bbody\b/.test(args.find(arg => arg.startsWith("query="))!) ? "全文" : "版本")

test("stdio 只提供 read 和 edit，声明只读 Shell 和优先编辑", async t => {
  const { client } = await connect(t)
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name).sort(), ["github-issue-edit", "github-issue-read"])
  const read = tools.find(tool => tool.name === "github-issue-read")!
  assert.deepEqual(Object.keys(read.inputSchema.properties!).sort(), ["cmd", "issue", "page", "refresh", "repo"])
  assert.deepEqual(read.inputSchema.required, ["issue"])
  assert.equal(read.annotations?.readOnlyHint, true)
  assert.match(read.description!, /只读虚拟 Shell/)
  assert.match(read.description!, /rg -l .*xargs cat/)
  assert.match(read.description!, /tree.*jq.*yq.*command -v/)
  assert.match(client.getInstructions()!, /优先用 github-issue-read/)
  assert.doesNotMatch(client.getInstructions()!, /github-issue-rg/)
  const edit = tools.find(tool => tool.name === "github-issue-edit")!
  assert.deepEqual(Object.keys(edit.inputSchema.properties!).sort(), ["dryRun", "edits", "issue", "repo"])
  assert.deepEqual(edit.inputSchema.required?.sort(), ["edits", "issue"])
  const edits = edit.inputSchema.properties!.edits as {
    items: { required: string[]; additionalProperties: boolean; properties: Record<string, { minLength?: number }> }
  }
  assert.deepEqual(edits.items.required.sort(), ["newText", "oldText", "path"])
  assert.equal(edits.items.additionalProperties, false)
  assert.equal(edits.items.properties.oldText.minLength, 1)
  assert.equal(edits.items.properties.newText.minLength ?? 0, 0)
  assert.match(client.getInstructions()!, /优先用 github-issue-edit/)
  assert.match(edit.description!, /^修改 GitHub Issue 正文或已有评论时，优先使用本工具。/)
  assert.match(edit.description!, /oldText.*非空.*唯一匹配.*追加.*文末原文.*删除/)
  assert.doesNotMatch(edit.description!, /apply_patch/)
  assert.equal(client.getServerVersion()?.version, pkg.version)
})

test("默认正文带行号，cat 取原文。多次读取复用正文和评论，只复查版本", async t => {
  const { call, calls, writes } = await connect(t)
  assert.match(await call("read", {}), /1\t# 标题\r\n +2\t第一行\r\n +3\t状态：计划\r\n +4\t待办\r\n$/)
  assert.equal(await call("read", { cmd: "cat body" }), url + "\n# 标题\r\n第一行\r\n状态：计划\r\n待办\r\n")
  assert.equal(await call("read", { cmd: "cat comment/5000000001" }), url + "\n待办\n修复 a+b\n结束\n")
  assert.deepEqual(fetches(calls()), ["全文", "版本", "版本"])
  assert.deepEqual(calls()[0].slice(4, 10), ["-f", "owner=demo", "-f", "repo=project", "-F", "number=7"])
  assert.deepEqual(writes(), [])
})

test("一次调用组合 rg、sed、awk、多级管道、循环和变量，各目标独立编号", async t => {
  const { call, calls, writes } = await connect(t)
  const cmd = [
    "rg -n -C1 '待办'",
    "sed -n '1p;3,4p' body",
    "rg -l '另一条|待办' comment/ | sort | xargs cat | head -4",
    "for f in $COMMENTS; do echo \"==$f\"; awk 'FNR == 2 {print FILENAME, FNR, $0}' \"$f\"; done",
  ].join("\n")
  const result = await call("read", { cmd })
  assert.match(result, /body-3-状态：计划\r\nbody:4:待办\r\n/)
  assert.match(result, /comment\/5000000001:1:待办\ncomment\/5000000001-2-修复/)
  assert.match(result, /# 标题\r\n状态：计划\r\n待办\r\n待办\n修复 a\+b\n结束\n另一条\n/)
  assert.match(result, /==comment\/5000000001\ncomment\/5000000001 2 修复 a\+b\n==comment\/5000000002\ncomment\/5000000002 2 结尾/)
  assert.doesNotMatch(result, /第一行|特殊/)
  assert.deepEqual(fetches(calls()), ["全文"])
  assert.deepEqual(writes(), [])
})

test("在一次只读调用中解析正文和评论里的 JSON、YAML、CSV、HTML 并执行内存 SQL", async t => {
  const { call, thread, writes } = await connect(t)
  thread({ url, body: '{"title":"测试"}', comments: [
    commentDoc(12, "status: done\n"),
    commentDoc(34, "name,count\nabc,2\ndef,3\n"),
    commentDoc(56, "<p>完成</p>"),
  ] })
  const cmd = [
    "jq -r '.title' body",
    "yq '.status' comment/12",
    "xan select name comment/34",
    "html-to-markdown comment/56",
    "sqlite3 :memory: 'select 6 * 7;'",
  ].join("\n")
  assert.equal(await call("read", { cmd }), url + "\n测试\ndone\nname\nabc\ndef\n完成\n42\n")
  assert.deepEqual(writes(), [])
})

test("目录查询、文本转换、校验和压缩管道可在只读文件系统中使用", async t => {
  const { call, thread } = await connect(t)
  thread({ url, body: "abc", comments: [commentDoc(12, "one A\n"), commentDoc(34, "one B\n")] })
  const cmd = [
    "readlink -f body",
    "join comment/12 comment/34",
    "expr 2 + 3",
    "echo abc | rev | base64 | base64 -d",
    "sha256sum body | cut -c 1-8",
    "tar -cf - body | gzip -c | zcat | tar -tf -",
  ].join("\n")
  assert.equal(await call("read", { cmd }), url + "\n/body\none A B\n5\ncba\nba7816bf\nbody\n")
})

test("rg 正则、字面量、上下文、空结果和出错，中文字符不损坏", async t => {
  const { call } = await connect(t)
  const rg = (args: string) => call("read", { cmd: "rg " + args })
  assert.match(await rg("-niF 'A+B'"), /5000000001:2:修复 a\+b/)
  assert.match(await rg("a+b"), /无匹配/)
  assert.equal(await call("read", { cmd: "head -1 body\nrg 无此内容" }), url + "\n# 标题\r\n")
  const ending = await rg("-n -C1 结束")
  assert.match(ending, /修复 a\+b\ncomment\/5000000001:3:结束/)
  assert.doesNotMatch(ending, /待办|另一条/)
  assert.match(await rg("-n 特殊"), /5000000003:1:特殊/)
  assert.match(await call("read", { cmd: "rg '['" }, true), /invalid regex/)
  assert.match(await call("read", { cmd: "cat comment/99" }, true), /comment\/99/)
})

test("120 条评论按 GitHub 顺序读取，跨第 100 条还能检索、读取指定评论", async t => {
  const { call, calls, thread, writes } = await connect(t)
  const comments = Array.from({ length: 120 }, (_, i) =>
    commentDoc(i + 1, i === 0 ? "" : i === 119 ? "末条\n- [ ] 复核" : "内容 " + (i + 1) + "\n下一行"))
  thread({ url, body: "正文\n".repeat(300), comments })
  const files = await call("read", { cmd: "rg --files" })
  assert.deepEqual(files.trim().split("\n").slice(1).sort(), ["body", ...comments.map((_, i) => "comment/" + (i + 1))].sort())
  const full = await call("read", { cmd: "awk '{print FILENAME, FNR, $0}' body $COMMENTS" })
  assert.match(full, /body 300 正文\ncomment\/2 1 内容 2\n/)
  assert.match(full, /comment\/9 2 下一行\ncomment\/10 1 内容 10/)
  assert.match(full, /comment\/120 1 末条\ncomment\/120 2 - \[ \] 复核\n$/)
  const result = await call("read", { cmd: "rg -lF -- '- [ ]' comment/* | xargs cat" })
  assert.equal(result, url + "\n末条\n- [ ] 复核")
  assert.deepEqual(fetches(calls()), ["全文", "版本", "版本"])
  assert.deepEqual(writes(), [])
})

test("保留空内容、换行、HTML、表情和字面 Shell 字符，空评论目录仍可用", async t => {
  const { call, thread } = await connect(t)
  const text = "<details>\r\n\r\n🙂 ; | $(cmd)  \r第三段"
  thread({ url, body: null, comments: [commentDoc(12, text), commentDoc(24, "")] })
  assert.equal(await call("read", { cmd: "cat body comment/12 comment/24" }), url + "\n" + text)
  assert.equal(await call("read", { cmd: "wc -c < body" }), url + "\n0\n")
  thread({ url, body: "正文", comments: [] })
  assert.equal(await call("read", { cmd: "ls comment && cat body" }), url + "\n正文")
})

test("分页保留原始换行，超长单行不会拆开代理对或丢失字符", async t => {
  const { call, calls, thread } = await connect(t)
  const text = "前".repeat(55_000) + "\r\n" + "后".repeat(50_000) + "\n末尾"
  thread({ url, body: text, comments: [] })
  const cmd = "cat body"
  const first = await call("read", { cmd })
  const last = await call("read", { cmd, page: 2 })
  const output = (s: string) => s.slice(s.indexOf("\n") + 1)
  assert.match(first, /page=2/)
  assert.ok(first.endsWith("\r\n"))
  assert.equal(output(first) + output(last), text)
  assert.match(await call("read", { cmd, page: 3 }, true), /共 2 页/)
  const line = "x".repeat(99_999) + "🙂剩余"
  thread({ url, body: line, updatedAt: t2, comments: [] })
  const one = output(await call("read", { cmd }))
  const two = output(await call("read", { cmd, page: 2 }))
  assert.ok(two.startsWith("🙂"))
  assert.equal(one + two, line)
  assert.deepEqual(fetches(calls()), ["全文", "版本", "版本", "版本", "全文", "版本"])
})

function change(path: string, oldText: string, newText: string) {
  return { path, oldText, newText }
}

const body = "body"
const comment = "comment/5000000001"
const other = "comment/5000000002"

test("同一目标的多个替换、插入和删除只读写一次并返回最终 diff", async t => {
  const { call, calls, writes } = await connect(t)
  const response = await call("edit", { edits: [
    change(body, "待办\n", ""), change(body, "# 标题", "# 标题二"),
    change(body, "第一行", "第一行\n"), change(body, "状态：计划", "状态：完成"),
  ] })
  assert.match(response, /\+# 标题二/)
  assert.match(response, /\+状态：完成/)
  assert.match(response, /-待办/)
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
  const response = await call("edit", { edits: [
    change(body, "待办", "完成"),
    change(comment, "修复 a+b", text),
    change(other, "另一条", "其他"),
    change(comment, "结束\n", "结束\n补充说明"),
  ] })
  assert.deepEqual(calls().map(args => args[1]), ["view", "repos/demo/project/issues/comments/5000000001",
    "repos/demo/project/issues/comments/5000000002", "--method", "--method", "--method"])
  assert.deepEqual(writes(), [
    { args: ["api", "--method", "PATCH", "repos/demo/project/issues/7", "--input", "-"],
      patch: { body: "# 标题\r\n第一行\r\n状态：计划\r\n完成\r\n" } },
    { args: ["api", "--method", "PATCH", "repos/demo/project/issues/comments/5000000001", "--input", "-"],
      patch: { body: "待办\n" + text + "\n结束\n补充说明" } },
    { args: ["api", "--method", "PATCH", "repos/demo/project/issues/comments/5000000002", "--input", "-"],
      patch: { body: "其他\n结尾\n" } },
  ])
  assert.equal(response.match(/已提交/g)?.length, 3)
  assert.match(response, /#issuecomment-5000000001/)
  assert.match(response, /#issuecomment-5000000002/)
})

test("旧补丁、无效目标和不完整的 edits 在任何 GitHub 请求前拒绝", async t => {
  const { call, calls } = await connect(t)
  const item = change(body, "待办", "完成")
  const valid = { edits: [item] }
  const legacy = { patch: "*** Begin Patch\n*** Update File: body\n+添加\n*** End Patch" }
  for (const input of [
    legacy, { ...valid, ...legacy }, item, { edits: [] }, { edits: [{ oldText: "待办", newText: "完成" }] },
    { ...valid, commentId: 5000000001 }, { ...valid, repo: "../repo" }, { ...valid, issue: -1 },
    { edits: [item, change("../other", "待办", "无效")] }, { edits: [change("comment/9007199254740992", "待办", "x")] },
    { edits: [{ ...item, line: 1 }] }, { edits: [{ path: body, newText: "缺少原文" }] },
    { edits: [{ path: body, oldText: "缺少替换内容" }] }, { ...valid, dryRun: "true" },
  ]) await call("edit", input, true)
  assert.deepEqual(calls(), [])
})

test("空 oldText 在访问 GitHub 前拒绝，空正文也不能通过 Edit 初始化", async t => {
  const { call, calls, thread, writes } = await connect(t)
  const valid = change(comment, "待办", "完成")
  for (const dryRun of [true, false]) {
    const error = await call("edit", { edits: [valid, change(body, "", "追加")], dryRun }, true)
    assert.match(error, /oldText 不能为空/)
  }
  assert.deepEqual(calls(), [])
  thread({ url, body: null, comments: [commentDoc(5000000001, "待办")] })
  const error = await call("edit", { edits: [valid, change(body, "标题", "# 标题")] }, true)
  assert.match(error, /body.*目标为空/)
  assert.deepEqual(writes(), [])
})

test("跨 Issue 评论、原文缺失、依赖前序结果或范围重叠均不写入", async t => {
  const { call, writes } = await connect(t)
  const first = change(body, "待办", "完成")
  const fail = (path: string, oldText: string) => call("edit", { edits: [first, change(path, oldText, "")] }, true)
  assert.match(await fail("comment/999", "待办"), /不属于/)
  assert.match(await fail(comment, "不存在"), /comment\/5000000001.*未找到原文/)
  assert.match(await fail(body, "完成"), /body.*edits\[1\].*未找到原文/)
  assert.match(await fail(body, "办"), /重叠/)
  assert.deepEqual(writes(), [])
})

test("重复内容给出原请求下标、候选行和上下文，整批不写入，补充标题后重试成功", async t => {
  const { call, thread, writes } = await connect(t)
  thread({ url, body: "标题", comments: [commentDoc(5000000001, "## 前端\n待办\n## 后端\n待办")] })
  const edits = [change(comment, "前端", "界面"), change(body, "标题", "# 标题"), change(comment, "待办", "完成")]
  const error = await call("edit", { edits }, true)
  assert.match(error, /comment\/5000000001.*edits\[2\].*匹配到 2 处/)
  assert.match(error, /第 2 行.*前端.*\n第 4 行.*后端/)
  assert.deepEqual(writes(), [])
  edits[2] = change(comment, "## 后端\n待办", "## 后端\n完成")
  await call("edit", { edits })
  assert.deepEqual(writes().map(write => write.patch.body), ["## 界面\n待办\n## 后端\n完成", "# 标题"])
})

test("预览保留尾空格，跳过无变化目标和相互抵消的编辑", async t => {
  const { call, writes } = await connect(t)
  const preview = await call("edit", { edits: [change(body, "待办", "待办\n进展"), change(comment, "待办", "待办  ")], dryRun: true })
  assert.equal(preview.match(/预览，未提交/g)?.length, 2)
  assert.match(preview, /\+待办  \n/)
  assert.match(await call("edit", { edits: [change(body, "待", ""), change(body, "办", "待办")] }), /内容无变化/)
  assert.match(await call("edit", { edits: [change(comment, "待办", "待办")] }), /内容无变化/)
  assert.deepEqual(writes(), [])
})

test("写入回执错误时说明已提交的目标，停止后续写入且不自动重试", async t => {
  const { call, writes } = await connect(t)
  const output = await call("edit", { edits: [
    change(body, "待办", "待办\n追加正文"), change(comment, "结束", "模拟回执异常"), change(other, "结尾", "不应写入"),
  ] }, true)
  assert.match(output, /已提交 body/)
  assert.match(output, /#issuecomment-5000000001.*无法确认写入结果.*后续目标未写入/)
  assert.equal(writes().length, 2)
})

test("并发读取同一 Issue 共用一次拉取和版本复查，命令环境相互独立", async t => {
  const { call, calls } = await connect(t)
  for (let i = 0; i < 2; i++) {
    const [one, two] = await Promise.all([
      call("read", { cmd: "f=body; head -1 $f" }),
      call("read", { cmd: "echo \"$f\"; tail -1 comment/5000000001" }),
    ])
    assert.equal(one, url + "\n# 标题\r\n")
    assert.equal(two, url + "\n\n结束\n")
  }
  assert.deepEqual(fetches(calls()), ["全文", "版本"])
})

test("正文变化、单条评论修改、新增、删除都刷新。先查版本，再按需获取全文", async t => {
  const { call, calls, thread } = await connect(t)
  const read = () => call("read", { cmd: "cat body $COMMENTS" })
  const entry = commentDoc(7, "旧评论")
  thread({ url, body: "旧正文\n", comments: [entry] })
  assert.equal(await read(), url + "\n旧正文\n旧评论")
  const updated = { url, body: "新正文\n", updatedAt: t2 }
  thread({ ...updated, comments: [entry] })
  assert.equal(await read(), url + "\n新正文\n旧评论")
  const changed = { ...entry, updatedAt: t2, body: "新评论\n" }
  thread({ ...updated, comments: [changed] })
  assert.equal(await read(), url + "\n新正文\n新评论\n")
  const added = commentDoc(12, "最后一条")
  thread({ ...updated, comments: [changed, added] })
  assert.ok((await read()).endsWith("新评论\n最后一条"))
  thread({ ...updated, comments: [added] })
  assert.equal(await read(), url + "\n新正文\n最后一条")
  assert.equal(await read(), url + "\n新正文\n最后一条")
  assert.deepEqual(fetches(calls()), ["全文", "版本", "全文", "版本", "全文", "版本", "全文", "版本", "全文", "版本"])
})

test("相同时间戳支持 refresh 强制拉取，账号、仓库和 gh 默认目标互不串用", async t => {
  const { call, calls, thread } = await connect(t)
  const cmd = "cat body"
  const base = { url, comments: [] }
  thread({ ...base, body: "旧" })
  await call("read", { cmd })
  thread({ ...base, body: "同秒更新" })
  assert.equal(await call("read", { cmd, refresh: true }), url + "\n同秒更新")
  thread({ ...base, viewer: "other", body: "新账号" })
  assert.equal(await call("read", { cmd, repo: "DEMO/Project" }), url + "\n新账号")
  const foreign = url.replace("demo", "other")
  thread({ ...base, url: foreign, body: "另一仓库" })
  assert.equal(await call("read", { cmd, repo: "other/project" }), foreign + "\n另一仓库")
  assert.equal(await call("read", { cmd, repo: undefined }), foreign + "\n另一仓库")
  assert.deepEqual(calls().at(-1)!.slice(4, 8), ["-F", "owner={owner}", "-F", "repo={repo}"])
  thread({ ...base, body: "默认目标变化" })
  assert.equal(await call("read", { cmd, repo: undefined }), url + "\n默认目标变化")
  assert.deepEqual(fetches(calls()), ["全文", "全文", "版本", "全文", "全文", "全文", "版本", "全文"])
})

test("验证失败时不回退旧内容，拒绝混入其他 Issue、重复评论、错误或缺页", async t => {
  const { call, calls, thread } = await connect(t)
  const base = { url, body: "旧内容", comments: [commentDoc(1, "A")] }
  thread(base)
  await call("read", {})
  for (const bad of [
    { error: "offline" }, { error: "FORBIDDEN" }, { totalCount: 2 },
    { url: url.replace("demo", "other") },
    { comments: [{ url: url.replace("7", "8") + "#issuecomment-123", body: "外部内容" }] },
    { comments: [{ url: url.replace("github.com", "example.org") + "#issuecomment-123", body: "外部内容" }] },
    { comments: [commentDoc(1, "A"), commentDoc(1, "B")] },
    { comments: Array.from({ length: 101 }, (_, i) => commentDoc(i + 1, "abc")), pageChanged: true },
  ]) {
    thread({ ...base, ...bad })
    const error = await call("read", {}, true)
    assert.doesNotMatch(error, /旧内容|外部内容/)
  }
  thread({ url, body: "已恢复", updatedAt: t2, comments: [] })
  assert.match(await call("read", {}), /已恢复/)
  assert.equal(fetches(calls()).at(-1), "全文")
})

test("Edit 使用最新原文，预览不清缓存，写入与回执异常都清缓存", async t => {
  const { call, calls, writes, thread } = await connect(t)
  const read = () => call("read", { cmd: "cat body $COMMENTS" })
  const data = { url, comments: [commentDoc(5000000001, "评论\n")] }
  thread({ ...data, body: "第一次\n" })
  await read()
  await call("edit", { edits: [change(body, "第一次", "预览")], dryRun: true })
  assert.doesNotMatch(await read(), /预览/)
  thread({ ...data, body: "远端新内容\n" })
  await call("edit", { edits: [change(body, "远端新内容", "已改")] })
  assert.equal(await read(), url + "\n已改\n评论\n")
  await call("edit", { edits: [change(comment, "评论", "评论\n模拟回执异常")] }, true)
  assert.equal(await read(), url + "\n已改\n评论\n模拟回执异常\n")
  assert.deepEqual(fetches(calls()), ["全文", "版本", "全文", "全文"])
  assert.equal(writes().length, 2)
})

test("混合读写命令不能写文件，即使 Shell 忽略失败也要报告写入尝试", async t => {
  const { call, thread, writes } = await connect(t)
  thread({ url, body: "status: open\n", comments: [] })
  for (const cmd of [
    "yq -i '.status = \"closed\"' body", "sort -o body body", "gzip body",
    "tar -cf archive.tar body", "sqlite3 db 'create table t(id);'",
  ]) {
    assert.match(await call("read", { cmd: cmd + " || true" }, true), /只读.*github-issue-edit/)
  }
  assert.equal(await call("read", { cmd: "cat body" }), url + "\nstatus: open\n")
  assert.deepEqual(writes(), [])
})

test("只读内存 Shell 不暴露宿主文件和环境，拒绝写入、外部命令和无限循环", async t => {
  const { call, writes } = await connect(t)
  const run = (cmd: string, error = false) => call("read", { cmd }, error)
  assert.equal(await run("echo \"$HOME|$ISSUE_TEST_HOST_ONLY|$GH_CONFIG_DIR\""), url + "\n/||\n")
  assert.doesNotMatch(await run("env; printenv"), /ISSUE_TEST_HOST_ONLY|not-in-shell|GH_CONFIG_DIR/)
  assert.equal(await run("name=one; echo $name"), url + "\none\n")
  assert.equal(await run("echo \"$name\""), url + "\n\n")
  for (const cmd of ["cat /etc/passwd", "cat /proc/self/environ", "cat ../calls.jsonl"]) {
    assert.match(await run(cmd, true), /No such file/)
  }
  for (const cmd of ["echo 坏 > body", "echo B >> comment/5000000001", "sed -i '1d' body", "echo hi > /tmp/test"]) {
    assert.match(await run(cmd, true), /只读.*github-issue-edit/)
  }
  const disabled = "mkdir mktemp rmdir touch rm cp mv ln chmod split tee yes sleep bash sh curl node js-exec python python3 gh"
  assert.equal(await run("for c in " + disabled + "; do if command -v \"$c\"; then exit 1; fi; done; echo ok"), url + "\nok\n")
  for (const cmd of [
    "gh --version", "rm body", "curl --version", "node --version", "python --version",
    "env sh -c 'echo no'", "timeout 1 bash -c 'echo no'",
  ]) {
    assert.match(await run(cmd, true), /退出码 127/)
  }
  assert.match(await run("while :; do :; done", true), /commands|limit|超时/)
  assert.match(await run("head -1 body"), /# 标题/)
  assert.deepEqual(writes(), [])
})

test("非法读取参数在访问 gh 前拒绝", async t => {
  const { call, calls } = await connect(t)
  for (const args of [
    { offset: 1 }, { limit: 2 }, { commentId: 42 }, { page: 0 }, { repo: "../project" },
    { issue: 0 }, { cmd: 42 }, { cmd: "  " }, { cmd: "cat body\0bad" },
    { cmd: "x".repeat(32_769) }, { refresh: "true" },
  ]) await call("read", args, true)
  assert.deepEqual(calls(), [])
})
