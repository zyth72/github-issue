import { McpServer } from "@modelcontextprotocol/server"
import { serveStdio } from "@modelcontextprotocol/server/stdio"
import { edit, editInput } from "./edit.ts"
import { read, readInput, rgInput, search } from "./read.ts"

function result(text: string) {
  return { content: [{ type: "text" as const, text }] }
}

serveStdio(() => {
  const server = new McpServer(
    { name: "github-issue", version: "1.0.0" },
    {
      instructions: "本服务是 gh CLI 的增强工具，用于单个 GitHub Issue 的正文与评论检索、按行读取和局部精确修改。涉及单个 Issue 的内容搜索、局部读取或修改时，优先使用本组工具，避免用 gh issue view 拉取全文或用 gh issue edit 整篇覆写；跨 Issue 搜索、列举、改标题/标签、发新评论等仍用 gh。",
    },
  )

  server.registerTool("github-issue-rg", {
    description: "gh 增强工具：在单个 GitHub Issue 的正文和全部评论中搜索，优先于 gh issue view --comments。返回 body:行号 或 comment/<ID>:行号（匹配用 :，上下文用 -），供后续 github-issue-read/edit 使用。跨 Issue 搜索请用 gh search issues。",
    inputSchema: rgInput,
    annotations: { readOnlyHint: true },
  }, async (args, ctx) => result(await search(args, ctx.mcpReq.signal)))

  server.registerTool("github-issue-read", {
    description: "gh 增强工具：按行局部读取单个 GitHub Issue 正文或单条评论的原始 Markdown（行号从 1 开始），读取长 Issue 或编辑前取原文时优先于 gh issue view。评论 ID 可用 github-issue-rg 查找。",
    inputSchema: readInput,
    annotations: { readOnlyHint: true },
  }, async (args, ctx) => result(await read(args, ctx.mcpReq.signal)))

  server.registerTool("github-issue-edit", {
    description: "gh 增强工具：局部精确替换单个 GitHub Issue 正文或单条评论的内容，优先于 gh issue edit 整篇覆写（改标题/标签/发新评论仍用 gh）。传 (oldText, newText) 或 edits 二选一，不可混用；内部读取最新原文，每处须唯一且不重叠（不唯一时补上下文），一次写回并返回 diff。",
    inputSchema: editInput,
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, async (args, ctx) => result(await edit(args, ctx.mcpReq.signal)))

  return server
})
