#!/usr/bin/env node
import assert from "node:assert/strict"
import { appendFileSync, existsSync, readFileSync } from "node:fs"

const args = process.argv.slice(2)
appendFileSync("calls.jsonl", JSON.stringify(args) + "\n")
const issue = "https://github.com/demo/project/issues/7"
const comment = issue + "#issuecomment-5000000001"
const body = "# 标题\r\n第一行\r\n状态：计划\r\n待办\r\n"
const comments = [
  { url: comment, body: "待办\n修复 a+b\n结束\n" },
  { url: issue + "#issuecomment-5000000002", body: "另一条\n结尾\n" },
  { url: issue + "#issuecomment-5000000003", body: "特殊\u20282:1:这段仍属于同一行" },
]

function respond(data: unknown) {
  process.stdout.write(JSON.stringify(data))
}

if (args[0] === "issue") {
  assert.equal(args[1], "view")
  assert.equal(args[2], "7")
  assert.equal(args[3], "--json")
  if (args[5]) assert.deepEqual(args.slice(5), ["--repo", "demo/project"])
  if (args[4] === "url,body,comments") {
    if (existsSync("thread.json")) respond(JSON.parse(readFileSync("thread.json", "utf8")))
    else respond({ url: issue, body, comments })
  } else {
    assert.equal(args[4], "url,body")
    respond({ url: issue, body })
  }
} else if (args.includes("PATCH")) {
  const patch = JSON.parse(readFileSync(0, "utf8"))
  appendFileSync("writes.jsonl", JSON.stringify({ args, patch }) + "\n")
  const id = args[3].split("/").at(-1)
  const url = id === "7" ? issue : issue + "#issuecomment-" + id
  respond({ html_url: url, body: patch.body.includes("模拟回执异常") ? "意外内容" : patch.body })
} else {
  assert.equal(args[0], "api")
  assert.match(args[1], /^repos\/(demo\/project|\{owner\}\/\{repo\})\/issues\/comments\/[0-9]+$/)
  const id = args[1].split("/").at(-1)
  const entry = comments.find(c => c.url.endsWith("-" + id))
  const foreign = "https://github.com/demo/project/issues/8#issuecomment-" + id
  respond({ html_url: entry?.url ?? foreign, body: entry?.body ?? "待办" })
}
