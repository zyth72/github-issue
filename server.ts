import { McpServer } from "@modelcontextprotocol/server"
import { serveStdio } from "@modelcontextprotocol/server/stdio"
import { edit, editInput } from "./edit.ts"
import pkg from "./package.json" with { type: "json" }
import { read, readInput } from "./read.ts"

function result(text: string) {
  return { content: [{ type: "text" as const, text }] }
}

serveStdio(() => {
  const server = new McpServer(
    { name: "github-issue", version: pkg.version },
    {
      instructions: "修改 GitHub Issue 正文或已有评论时，优先用 github-issue-edit 提交 Codex apply_patch 补丁。搜索或读取单个 Issue 时优先用 github-issue-read，把多段正文和多条评论合并到一次调用的 cmd 中。两个工具都使用 body 和 comment/<ID>。跨 Issue 搜索、列举、改标题或标签、发新评论仍用 gh。",
    },
  )

  server.registerTool("github-issue-read", {
    description: "搜索或读取单个 GitHub Issue 的正文和评论时，优先使用本工具。一次用多行 cmd 组合查询，避免逐条调用。返回带目标名和局部行号的原始 Markdown，供 github-issue-edit 定位。\n" +
      "cat body comment/* 读整个讨论，cat comment/123 comment/456 读指定评论，sed -n '1,10p;30,50p' body 读多段。rg --files 列目标名。rg -n -C 3 '关键词' 默认搜索正文和所有评论，可指定目标，支持 -i -F -e -A -B -C -m -l。rg -l '关键词' comment/* | xargs cat 直接读命中评论全文，也可接 xargs sed -n '1,10p'。仅限以上只读语法。",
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
