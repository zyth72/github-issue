# GitHub Issue MCP

Codex、Agy 和 OMP 通过本地 stdio 启动 `server.ts`。工具直接执行 `gh` 和 `rg`，沿用当前用户的 GitHub 登录。跨 Issue 检索、列表、创建和追加评论继续用 `gh`。

## 用 `github-issue-read` 一次搜索和读取

传入正整数 `issue`，建议明确指定 `repo`。省略 `repo` 时沿用 `gh` 的 `GH_REPO` 或工作目录。省略 `cmd` 时读取完整正文。

把同一 Issue 的操作写进一个 `cmd`，用换行或引号外的分号隔开。这个例子先在正文和所有评论中找「需求变更」，再读正文的两个区间和两条指定评论。

```json
{
  "repo": "demo/project",
  "issue": 123,
  "cmd": "rg -n -C 5 '需求变更'\nsed -n '10,30p;80,120p' body\ncat comment/123 comment/456"
}
```

还不知道评论 ID 时，可以一次拿到包含关键词的评论全文。同一条评论命中多行也只返回一次。

```json
{"repo":"demo/project","issue":123,"cmd":"rg -l '待办|已确认' comment/* | xargs cat"}
```

| 需要的内容 | `cmd` |
| --- | --- |
| 正文和全部评论 | `cat body comment/*` |
| 列出正文和每条评论的目标名（含空评论） | `rg --files` |
| 指定评论的原文 | `cat comment/456` |
| 多条评论各自的前 5 行和最后一行 | `sed -n '1,5p;$p' comment/123 comment/456` |
| 正文中含字面量 `a+b` 的行，忽略大小写 | `rg -iF 'a+b' body` |
| 包含「状态」的评论 ID | `rg -l '状态' comment/*` |
| 包含「状态」的每条评论的前 10 行 | `rg -l '状态' comment/* \| xargs sed -n '1,10p'` |

**目标和行号**　`body` 是正文，`comment/456` 中的数字取自评论链接 `#issuecomment-456`，`comment/*` 按讨论顺序展开。每个目标从第 1 行开始编号。`cat` 和 `sed` 输出原始 Markdown，保留空行和 HTML 标签。复制到补丁时去掉行号和分隔制表符。`rg` 的命中行形如 `body:12:`，上下文形如 `comment/456-3-`，不会跨评论取上下文。

**只读命令范围**

- `cat` 和 `sed -n` 都可指定多个目标。`sed` 支持 `5p`、`10,30p`、`20,$p` 和 `$p`。区间包含两端，重叠行按原文顺序只显示一次。
- `rg` 默认在正文和全部评论中搜索单行正则。可指定目标，支持 `-n`、`-i`、`-F`、多个 `-e`、`-A`、`-B`、`-C`、`-m`（每个目标最多命中几行）和 `-l`（仅列目标名）。含空格、管道符或分号的搜索词建议用单引号包裹。以减号开头的搜索词可写成 `rg -F -- '- [ ]'`。
- 允许的管道只有 `rg -l … | xargs cat` 和 `rg -l … | xargs sed -n '…'`。服务直接调用 `gh` 和 `rg`，在内存中处理选行和管道。不会执行 Shell、`sed` 脚本或 `xargs` 进程，也不接受本机文件路径作为目标。

**读取次数和分页**　一次调用最多接受 64 条命令，`cmd` 最长 32,768 个 UTF-16 代码单元。单个明确目标只加载该目标。多目标查询调用一次 `gh` 获取讨论，所有命令共用这份数据，`gh` 内部可能分页请求 GitHub。输出约每 100,000 个 UTF-16 代码单元按完整行分页。出现续读提示时，保持原参数并传入提示中的 `page`。每次调用都会重新获取数据，讨论变化时分页位置也可能变化。

## 用 `github-issue-edit` 一次修改多处

把完整的 Codex `apply_patch` 文本传给 `patch`。目标名沿用 `rg` 的输出，`body` 代表正文，`comment/456` 代表已有评论 456。只支持 `*** Update File`，不会访问补丁里指定的本机路径，也不会创建、移动或删除评论。

例如，要在正文的「第一段」和「第二段」之间插入空行，可以这样预览。确认后去掉 `dryRun` 即可写入。

```json
{
  "repo": "demo/project",
  "issue": 123,
  "patch": "*** Begin Patch\n*** Update File: body\n@@\n 第一段\n+\n 第二段\n*** End Patch",
  "dryRun": true
}
```

同一次调用还可以改正文中的两个位置和一条评论。下面展示的是 `patch` 字符串中的原始文本。

```text
*** Begin Patch
*** Update File: body
@@
-状态：计划
+状态：进行中
@@ ## 后端
-- [ ] 回归测试
+- [x] 回归测试
*** Update File: comment/456
@@
+
+测试已经通过。
*** End Patch
```

- 行首的空格表示保留整行，`-` 删除整行，`+` 新增整行。单独的 `+` 新增空行，单独的 `-` 删除空行。纯新增段会追加到末尾，也可用于填写空正文。要插到中间，请带上相邻的上下文行。
- 同一目标下的多个 `@@` 段按顺序在同一份原文中向后匹配。先找完全一致的片段，找不到时再放宽空白和常见标点的匹配。重复内容取第一个匹配，可用 `@@ ## 后端` 从指定标题之后开始查找。段末写 `*** End of File` 可限定在末尾匹配。
- 上下文保留原始文本和换行符。新增行使用原文第一个换行符，默认 LF。与 Codex 一样，非空结果会补齐末行换行。

**一次调用的读写过程**　每个目标只读取一次。在内存中按顺序处理所有修改，重复的 `*** Update File` 可以接着修改上一个块的结果。工具检查评论归属并匹配全部补丁，任何一处失败都不会开始写入。`dryRun: true` 只预览最终 diff。

提交时，每个有变化的目标只向 GitHub 写入一次完整的 `body` 字段，核对回执后合并返回 diff。多个目标分别写入，无法保证同时成功。若中途失败，工具会列出已经确认的目标并停止。请先用 `github-issue-read` 核实，避免重复追加。并发修改同一目标仍可能相互覆盖。

## 升级到 3.0

重新连接 MCP 服务以刷新工具列表和参数。现在只提供 `github-issue-read` 和 `github-issue-edit`。

- 旧的 `github-issue-rg` 已合并进 `github-issue-read`。把搜索改写为 `cmd` 中的 `rg` 命令。
- 旧的读取参数 `commentId`、`offset`、`limit` 已移除。例如从评论 456 的第 10 行读 5 行，使用 `sed -n '10,14p' comment/456`。
- 编辑接口与 2.0 一致。从 1.x 升级时请将 `oldText`、`newText` 或 `edits` 改写成 `patch`。

补丁处理移植自 [OpenAI Codex 0.180.0 的 apply-patch](https://github.com/openai/codex/tree/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/apply-patch/src)，无需安装 Codex。相关 [许可](third_party/codex/LICENSE) 和 [修改说明](third_party/codex/NOTICE) 随代码提供。

## 本机维护

使用 Node.js 26 及以上版本，在此目录运行 `npm ci --ignore-scripts` 可恢复依赖。`npm run check` 检查类型。`npm test` 使用临时目录、模拟的 `gh` 和本机 `rg`，不会访问 GitHub。

下列用户配置中都已登记 `github-issue`。更换 Node.js 版本并移除原来的可执行文件后，需要同步更新三处的 `command` 和 `env.PATH`。

- Codex 使用 `~/.codex/config.toml`
- Agy 使用 `~/.gemini/config/mcp_config.json`
- OMP 默认配置使用 `~/.omp/agent/mcp.json`
