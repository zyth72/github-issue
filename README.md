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

**github-issue-edit** 内部读取最新内容并检查目标归属。每处原文都必须唯一匹配，换行兼容 LF 和 CRLF。空的 `newText` 删除匹配片段。空的 `oldText` 仅用于填写空正文。去掉 `dryRun` 就会提交。

```json
{"repo":"demo/project","issue":123,"commentId":456,"oldText":"待实施","newText":"已完成","dryRun":true}
```

同一个目标的多处修改可以用 `edits` 一次提交。每处都在同一份原文中定位。匹配缺失、重复或重叠时整批取消。

```json
{"repo":"demo/project","issue":123,"edits":[{"oldText":"[ ] 编码","newText":"[x] 编码"},{"oldText":"[ ] 测试","newText":"[x] 测试"}],"dryRun":true}
```

只向 GitHub 提交所选目标的完整 `body` 字段。没有锁和版本检查，同时改同一目标仍可能相互覆盖。写入结果不明时先用 `github-issue-read` 核实。

## 本机维护

使用 Node.js 26 及以上版本，在此目录运行 `npm ci --ignore-scripts` 可恢复依赖。`npm run check` 检查类型。`npm test` 使用临时目录、模拟的 `gh` 和本机 `rg`，不会访问 GitHub。

下列用户配置中都已登记 `github-issue`。更换 Node.js 版本并移除原来的可执行文件后，需要同步更新三处的 `command` 和 `env.PATH`。

- Codex 使用 `~/.codex/config.toml`
- Agy 使用 `~/.gemini/config/mcp_config.json`
- OMP 默认配置使用 `~/.omp/agent/mcp.json`
