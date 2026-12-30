import { McpServer } from "@modelcontextprotocol/server"
import { serveStdio } from "@modelcontextprotocol/server/stdio"
import { edit, editInput } from "./edit.ts"
import pkg from "./package.json" with { type: "json" }
import { read, readInput, rgInput, search } from "./read.ts"

function result(text: string) {
  return { content: [{ type: "text" as const, text }] }
}

serveStdio(() => {
  const server = new McpServer(
    { name: "github-issue", version: pkg.version },
    {
      instructions: "修改 GitHub Issue 正文或已有评论时，优先用 github-issue-edit 提交 Codex apply_patch 补丁。需要定位原文时，优先用 github-issue-rg 搜索单个 Issue 的正文和评论，用 github-issue-read 按行读取。补丁目标沿用 rg 返回的 body 和 comment/<ID>。跨 Issue 搜索、列举、改标题或标签、发新评论仍用 gh。",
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
    description: "修改 GitHub Issue 正文或已有评论时，优先使用本工具。支持局部修改、插入、删除、追加和多处批量编辑，无需读取或生成完整正文。优先于 `gh issue edit` 和 GitHub MCP 的全文覆写操作。\n" +
      "使用 Codex apply_patch 格式，目标写 *** Update File: body 或 *** Update File: comment/<ID>。同一 Issue 可一次提交多个目标和多个 @@ 段，在内存中合并后每个目标只写一次，返回最终 diff。行首空格保留上下文，- 删除，+ 新增，去掉 read 的行号。单独的 + 插入空行，纯新增段追加到末尾。重复内容按顺序取首个匹配，可用 @@ 标题 从该行之后定位。dryRun 可预览。",
    inputSchema: editInput,
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, async (args, ctx) => result(await edit(args, ctx.mcpReq.signal)))

  return server
})
