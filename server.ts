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
      instructions: "修改 GitHub Issue 正文或已有评论时，优先用 github-issue-edit 提交局部修改。搜索或读取单个 Issue 时优先用 github-issue-read，在一次 cmd 中用只读 Shell 搜索正文和多条评论。两个工具都使用 body 和 comment/<ID>。填写空正文、跨 Issue 搜索、列举、改标题或标签、发新评论仍用 gh。",
    },
  )

  server.registerTool("github-issue-read", {
    description: "搜索或读取单个 GitHub Issue 时优先使用本工具。只读虚拟 Shell 中的 body 是正文，comment/<ID> 是已有评论。把多段、多条查询写进一次 cmd，支持管道、循环和多行命令。每次自动检查更新。\n" +
      "rg -n -C 3 '关键词' 搜整个讨论，rg --files 或 tree 列目标，ls comment 列评论 ID，sed -n '1,10p;30,50p' body 读多段，cat comment/123 comment/456 读原文，rg -l '关键词' comment/ | xargs cat 读命中评论。按讨论顺序带文件名和行号读全部可用 awk '{print FILENAME, FNR, $0}' body $COMMENTS。支持 jq、yq、xan、sqlite3 :memory: 和 html-to-markdown，可用 command -v 检查命令。无法访问本机或网络，修改请用 github-issue-edit。",
    inputSchema: readInput,
    annotations: { readOnlyHint: true },
  }, async (args, ctx) => result(await read(args, ctx.mcpReq.signal)))

  server.registerTool("github-issue-edit", {
    description: "修改 GitHub Issue 正文或已有评论时，优先使用本工具。支持局部修改、插入、删除、追加和多处批量编辑，无需读取或生成完整正文。优先于 `gh issue edit` 和 GitHub MCP 的全文覆写操作。\n" +
      "传入 edits 数组，每项包含 path、oldText、newText。oldText 必须非空且在目标原文中唯一匹配，去掉行号，重复时根据提示补充上下文。插入时保留相邻原文，追加时把文末原文替换为原文加上新内容。newText 为空则删除。不会自动加换行。多处修改不能重叠，全部校验通过后每个目标只写一次。dryRun 可预览 diff。",
    inputSchema: editInput,
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, async (args, ctx) => result(await edit(args, ctx.mcpReq.signal)))

  return server
})
