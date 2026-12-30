#!/usr/bin/env node
import assert from "node:assert/strict"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"

const args = process.argv.slice(2)
appendFileSync("calls.jsonl", JSON.stringify(args) + "\n")
const issue = "https://github.com/demo/project/issues/7"
type Item = { url: string; body: string | null; id?: string; updatedAt?: string; lastEditedAt?: string }
type Fixture = Item & {
  comments: Item[]
  viewer?: string
  error?: string
  totalCount?: number
  pageChanged?: boolean
}
const thread: Fixture = existsSync("thread.json") ? JSON.parse(readFileSync("thread.json", "utf8")) : {
  url: issue, body: "# 标题\r\n第一行\r\n状态：计划\r\n待办\r\n",
  comments: [
    { url: issue + "#issuecomment-5000000001", body: "待办\n修复 a+b\n结束\n" },
    { url: issue + "#issuecomment-5000000002", body: "另一条\n结尾\n" },
    { url: issue + "#issuecomment-5000000003", body: "特殊\u20282:1:这段仍属于同一行" },
  ],
}

function respond(data: unknown) {
  process.stdout.write(JSON.stringify(data))
}

if (args[1] === "graphql") {
  assert.deepEqual(args.slice(0, 4), ["api", "graphql", "--paginate", "--slurp"])
  const query = args.find(arg => arg.startsWith("query="))!
  assert.match(query, /comments\(first: 100, after: \$endCursor\)/)
  assert.match(query, /viewer \{ id \}/)
  assert.equal(query.match(/updatedAt/g)?.length, 2)
  const full = /\bbody\b/.test(query)
  assert.equal(query.match(/\burl\b/g)?.length, full ? 2 : 1)
  function doc(item: Item) {
    return {
      url: item.url, id: item.id ?? item.url,
      updatedAt: item.updatedAt ?? "2026-01-01T00:00:00Z", lastEditedAt: item.lastEditedAt ?? null,
      ...(full ? { body: item.body } : {}),
    }
  }
  if (thread.error === "offline") {
    process.stderr.write("模拟网络故障")
    process.exit(1)
  }
  const pages = []
  for (let start = 0; start === 0 || start < thread.comments.length; start += 100) {
    const hasNextPage = start + 100 < thread.comments.length
    const comments = {
      totalCount: thread.totalCount ?? thread.comments.length,
      pageInfo: { hasNextPage, endCursor: hasNextPage ? String(start + 100) : null },
      nodes: thread.comments.slice(start, start + 100).map(item => ({ ...doc(item), url: full ? item.url : undefined })),
    }
    const current = doc(thread)
    if (thread.pageChanged && start) current.updatedAt = "2026-04-03T00:00:00Z"
    pages.push({
      data: { viewer: { id: thread.viewer ?? "user" }, repository: { issue: { ...current, comments } } },
      errors: thread.error ? [{ message: thread.error }] : undefined,
    })
  }
  respond(pages)
} else if (args[0] === "issue") {
  assert.deepEqual(args.slice(1, 5), ["view", "7", "--json", "url,body"])
  if (args[5]) assert.deepEqual(args.slice(5), ["--repo", "demo/project"])
  respond({ url: thread.url, body: thread.body })
} else if (args.includes("PATCH")) {
  const patch = JSON.parse(readFileSync(0, "utf8"))
  appendFileSync("writes.jsonl", JSON.stringify({ args, patch }) + "\n")
  const id = args[3].split("/").at(-1)
  const item = args[3].includes("/comments/") ? thread.comments.find(c => c.url.endsWith("-" + id))! : thread
  // Keep the old timestamps to exercise invalidation even within the same second.
  item.body = patch.body
  writeFileSync("thread.json", JSON.stringify(thread))
  respond({ html_url: item.url, body: patch.body.includes("模拟回执异常") ? "意外内容" : patch.body })
} else {
  assert.equal(args[0], "api")
  assert.match(args[1], /^repos\/(demo\/project|\{owner\}\/\{repo\})\/issues\/comments\/[0-9]+$/)
  const id = args[1].split("/").at(-1)
  const entry = thread.comments.find(c => c.url.endsWith("-" + id))
  const foreign = "https://github.com/demo/project/issues/8#issuecomment-" + id
  respond({ html_url: entry?.url ?? foreign, body: entry?.body ?? "待办" })
}
