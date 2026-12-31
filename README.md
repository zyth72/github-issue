# GitHub Issue MCP

让模型一次搜索、读取一个 GitHub Issue 的正文和多条评论，再用原文片段定位修改。服务通过本地 stdio 启动，沿用 `gh` 的登录。它只提供两个工具，跨 Issue 检索、列举、创建、修改标题或标签、追加新评论仍可用 `gh`。

## 用 `github-issue-read` 搜索和读取

传入正整数 `issue`，建议明确指定 `repo`。省略 `repo` 时沿用 `gh` 的 `GH_REPO` 或工作目录。省略 `cmd` 时执行 `nl -ba body`，按行显示正文。

每次调用创建一个只读的内存 Shell。根目录里有正文 `body` 和评论目录 `comment/`。`comment/456` 中的数字取自 GitHub 链接的 `#issuecomment-456`。文件名也可以直接用作编辑目标。

例如，先在整个讨论里搜索「需求变更」，再读两段正文，最后输出命中「已确认」的评论。三个操作只需一次调用。

```json
{
  "repo": "demo/project",
  "issue": 123,
  "cmd": "rg -n -C 3 '需求变更'\nsed -n '10,30p;80,120p' body\nrg -l '已确认' comment/ | xargs cat"
}
```

| 需要的内容 | `cmd` |
| --- | --- |
| 列出文件名，包括空评论 | `rg --files` |
| 查看目录树或列出评论 ID | `tree` 或 `ls comment` |
| 提取 JSON 正文中的字段 | `jq -r '.status' body` |
| 读取 YAML 评论中的字段 | `yq '.status' comment/123` |
| 将 HTML 评论转换为 Markdown | `html-to-markdown comment/123` |
| 读取一条或多条评论的原文 | `cat comment/123 comment/456` |
| 在正文中搜索字面量，忽略大小写 | `rg -niF 'a+b' body` |
| 搜索所有评论，显示命中行及前后各三行 | `rg -n -C 3 '待办\|已确认' comment/` |
| 读取正文的多个区间，保留原行号 | `nl -ba body \| sed -n '1,5p;15,20p'` |
| 按讨论顺序列出正文和所有评论，显示文件名和行号 | `awk '{print FILENAME, FNR, $0}' body $COMMENTS` |
| 依次取每条评论的前五行 | `for f in $COMMENTS; do echo "== $f"; head -5 "$f"; echo; done` |

`$COMMENTS` 展开为按 GitHub 返回顺序排列的评论路径，路径只包含固定前缀和数字。Shell 通配符 `comment/*` 按文件名排序。空讨论仍有 `comment/` 目录。

**输出**　首行是 Issue 链接，其后是命令输出。`cat` 保留原始 Markdown，包括 HTML 标签、空行和末尾换行。相邻文件没有自动分隔符，想区分来源时可用上表的 `awk` 命令。复制到 `oldText` 时去掉文件名和行号。`rg` 无匹配会给出提示。命令出错时可查看退出码和错误信息。

**缓存**　第一次读取用 [`gh api graphql`](https://cli.github.com/manual/gh_api) 分页拉取正文和全部评论。再次读取时只查询当前账号、Issue 和每条评论的标识与时间戳，不请求 Markdown 内容。版本相同就复用内存中的文件，正文变化、评论增删或编辑、账号变化都会重新加载。检查失败会报错。正文和评论按每页 100 条评论查询。一次调用内的命令共用同一份内容。同时读取同一个 Issue 会共享正在进行的拉取或复查，各自运行独立的 Shell。

缓存只在同一个 MCP 服务进程中生效。每个讨论从上次成功拉取全文或核对版本一致时起，**空闲 10 分钟后自动清除**，下次读取会重新拉取全文。检查失败不会延长缓存时间。缓存最多保留最近使用的 32 个讨论，按内容和版本信息的 UTF-8 字节数合计最多 32 MiB。进程退出后清空。

远端在同一秒内连续修改可能无法通过时间戳区分，这时可传入 `"refresh": true` 强制拉取。Edit 写入后会清除对应缓存，即使未收到有效回执也会清除。

**命令范围**　[just-bash](https://github.com/vercel-labs/just-bash) 在独立的 Node.js 工作线程中解释命令。支持管道、循环、变量和 [白名单中的命令](shell-worker.ts)，包括文本检索、文件信息、编码与校验、压缩流以及 `jq`、`yq`、`xan` 和 `sqlite3`。用 `command -v jq` 检查命令是否可用。虚拟目录里没有实际的可执行文件，`which` 可能查不到。选项和本机工具可能有差异。

只读限制也适用于有写入选项的命令。使用 `gzip -c body | base64` 输出压缩数据，使用 `sqlite3 :memory: 'select 6 * 7'` 在内存中计算。写文件、`sed -i`、`yq -i`、`sort -o` 和保存数据库都会报错。Shell 没有挂载本机目录，不传入宿主环境变量，不提供网络命令、`bash`、`sh`、Python 或 JavaScript 执行器。每次调用后清空 Shell 变量。

**限制和分页**　`cmd` 最长 32,768 个 UTF-16 代码单元。Shell 执行限时 8 秒，输出上限 16 MiB，过大时请用搜索或选行缩小范围。结果每 100,000 个 UTF-16 代码单元优先按完整行分页，超长单行会拆分。出现续读提示时，保持原参数并传入提示中的 `page`。每次翻页都会检查版本并重新执行命令，讨论变化时分页位置也可能变化。

## 用 `github-issue-edit` 一次修改多处

传入 `edits` 数组，每项包含 `path`、`oldText` 和 `newText`。`path` 沿用 Read 的文件名，`body` 代表正文，`comment/456` 代表已有评论 456。工具不会访问本机文件，也不会创建或删除评论。

例如，在正文的两行之间插入一行，勾选「后端」下的任务，并给已有评论追加说明。加上 `dryRun: true` 可预览最终 diff，去掉后即可写入。

```json
{
  "repo": "demo/project",
  "issue": 123,
  "edits": [
    { "path": "body", "oldText": "第一段\n第二段", "newText": "第一段\n新增段落\n第二段" },
    { "path": "body", "oldText": "## 后端\n- [ ] 测试", "newText": "## 后端\n- [x] 测试" },
    { "path": "comment/456", "oldText": "等待测试。", "newText": "等待测试。\n\n测试已经通过。" }
  ],
  "dryRun": true
}
```

| 操作 | `oldText` | `newText` |
| --- | --- | --- |
| 替换 | 唯一的原文片段 | 修改后的文本 |
| 插入 | 插入点旁的唯一原文 | 保留原文，在前面或后面加新内容 |
| 追加 | 文末的唯一原文 | 保留文末原文，在后面加上新内容 |
| 删除 | 要删除的原文，删整行时可包含换行 | `""` |

**定位**　每项都在对应目标的同一份原文中匹配。`oldText` 必须非空且恰好出现一次。重复时工具会列出最多 5 个候选位置的行号、列号和上下文。把能区分它们的标题或相邻文字同时放进 `oldText` 和 `newText` 后重试。多处修改不能重叠，涉及同一段时请合并成一项。

**追加**　可用 `tail -n 5 comment/456` 读取末尾。上例假设评论以「等待测试。」结束。若后来有人在其后添加了内容，修改仍会紧跟匹配到的原文。空正文没有可匹配的片段，确认仍为空后可用 `gh issue edit` 单独填写。

**格式**　按字面匹配，区分大小写、缩进、标点和行尾空格。匹配时 LF、CRLF 和 CR 视为相同换行。替换范围外的原文保持不变，工具不会自动补空格、空行或末尾换行。

**读写**　每个目标只读取一次。工具先核对评论归属并检查全部修改，任何一处校验失败都不会开始写入。提交时，每个有变化的目标只向 GitHub 写入一次完整的 `body` 字段，核对回执后合并返回 diff。

多个目标分别写入，无法保证同时成功。若中途失败，工具会列出已经确认的目标并停止。请先用 `github-issue-read` 核实，避免重复追加。并发修改同一目标仍可能相互覆盖。

## 升级到 5.0

重新连接 MCP 服务以刷新参数。`github-issue-edit` 改用 `edits` 数组，移除了旧的 `patch` 参数。`repo`、`issue`、`dryRun` 和 `github-issue-read` 的用法不变。

## 本机维护

使用 Node.js 26 及以上版本，安装支持 `gh api graphql --paginate --slurp` 的 GitHub CLI 并登录。在此目录运行 `npm ci --ignore-scripts` 恢复依赖。用 `node server.ts` 启动 stdio 服务。`npm run check` 检查类型，`npm test` 使用临时目录和模拟的 `gh`，无需本机 `rg`，不会访问 GitHub。

下列用户配置中都已登记 `github-issue`。更换 Node.js 版本并移除原来的可执行文件后，需要同步更新三处的 `command` 和 `env.PATH`。

- Codex 使用 `~/.codex/config.toml`
- Agy 使用 `~/.gemini/config/mcp_config.json`
- OMP 默认配置使用 `~/.omp/agent/mcp.json`
