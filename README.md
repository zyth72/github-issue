# GitHub Issue MCP

Codex、Agy 和 OMP 通过本地 stdio 启动 `server.ts`。工具直接执行 `gh` 和 `rg`，沿用当前用户的 GitHub 登录。跨 Issue 检索、列表、创建和追加评论继续用 `gh`。

## 找到片段再修改

每次提供一个正整数 `issue`。建议明确传 `repo`，省略时由 `gh` 根据 `GH_REPO` 或进程工作目录推断。下面使用示例仓库，编辑示例只预览。

**github-issue-rg** 搜索该 Issue 的正文和所有评论。默认使用单行正则，传 `fixed: true` 可按字面量搜索。默认返回前 30 条命中行。`body:12:` 表示正文第 12 行，`comment/456:3:` 表示评论 456 的第 3 行。上下文行使用减号分隔。较长的行会截取命中附近的文本。

```json
{"repo":"demo/project","issue":123,"pattern":"状态","ignoreCase":true,"context":2,"limit":10}
```

**github-issue-read** 按行读取一个目标的 Markdown。省略 `commentId` 读取正文，提供数字 ID 则只读该评论。`offset` 从 1 开始，默认读取 200 行。复制原文时去掉行号和分隔制表符。

```json
{"repo":"demo/project","issue":123,"commentId":456,"offset":1,"limit":8}
```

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

**从 1.x 升级**　重新连接 MCP 服务以刷新工具参数。2.0 已移除编辑参数 `oldText`、`newText`、`edits` 和 `commentId`。读取单条评论时仍使用 `commentId`。

补丁处理移植自 [OpenAI Codex 0.180.0 的 apply-patch](https://github.com/openai/codex/tree/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/apply-patch/src)，无需安装 Codex。相关 [许可](third_party/codex/LICENSE) 和 [修改说明](third_party/codex/NOTICE) 随代码提供。

## 本机维护

使用 Node.js 26 及以上版本，在此目录运行 `npm ci --ignore-scripts` 可恢复依赖。`npm run check` 检查类型。`npm test` 使用临时目录、模拟的 `gh` 和本机 `rg`，不会访问 GitHub。

下列用户配置中都已登记 `github-issue`。更换 Node.js 版本并移除原来的可执行文件后，需要同步更新三处的 `command` 和 `env.PATH`。

- Codex 使用 `~/.codex/config.toml`
- Agy 使用 `~/.gemini/config/mcp_config.json`
- OMP 默认配置使用 `~/.omp/agent/mcp.json`
