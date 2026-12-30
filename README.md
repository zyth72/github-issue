# GitHub Issue MCP

让模型一次搜索、读取一个 GitHub Issue 的正文和多条评论，再用局部补丁修改原文。服务通过本地 stdio 启动，沿用 `gh` 的登录。它只提供两个工具，跨 Issue 检索、列举、创建、修改标题或标签、追加新评论仍可用 `gh`。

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
| 读取一条或多条评论的原文 | `cat comment/123 comment/456` |
| 在正文中搜索字面量，忽略大小写 | `rg -niF 'a+b' body` |
| 搜索所有评论，显示命中行及前后各三行 | `rg -n -C 3 '待办\|已确认' comment/` |
| 读取正文的多个区间，保留原行号 | `nl -ba body \| sed -n '1,5p;15,20p'` |
| 按讨论顺序列出正文和所有评论，显示文件名和行号 | `awk '{print FILENAME, FNR, $0}' body $COMMENTS` |
| 依次取每条评论的前五行 | `for f in $COMMENTS; do echo "== $f"; head -5 "$f"; echo; done` |

`$COMMENTS` 展开为按 GitHub 返回顺序排列的评论路径，路径只包含固定前缀和数字。Shell 通配符 `comment/*` 按文件名排序。空讨论仍有 `comment/` 目录。

**输出**　首行是 Issue 链接，其后是命令输出。`cat` 保留原始 Markdown，包括 HTML 标签、空行和末尾换行。相邻文件没有自动分隔符，想区分来源时可用上表的 `awk` 命令。复制到补丁时去掉文件名和行号。`rg` 无匹配会给出提示。命令出错时可查看退出码和错误信息。

**缓存**　第一次读取用 [`gh api graphql`](https://cli.github.com/manual/gh_api) 分页拉取正文和全部评论。再次读取时只查询当前账号、Issue 和每条评论的标识与时间戳，不请求 Markdown 内容。版本相同就复用内存中的文件，正文变化、评论增删或编辑、账号变化都会重新加载。检查失败会报错。正文和评论按每页 100 条评论查询。一次调用内的命令共用同一份内容。同时读取同一个 Issue 会共享正在进行的拉取或复查，各自运行独立的 Shell。

缓存只在同一个 MCP 服务进程中生效。每个讨论从上次成功拉取全文或核对版本一致时起，**空闲 10 分钟后自动清除**，下次读取会重新拉取全文。检查失败不会延长缓存时间。缓存最多保留最近使用的 32 个讨论，按内容和版本信息的 UTF-8 字节数合计最多 32 MiB。进程退出后清空。

远端在同一秒内连续修改可能无法通过时间戳区分，这时可传入 `"refresh": true` 强制拉取。Edit 写入后会清除对应缓存，即使未收到有效回执也会清除。

**命令范围**　[just-bash](https://github.com/vercel-labs/just-bash) 在独立的 Node.js 工作线程中解释命令。支持管道、循环、变量和常用的文本命令，如 `rg`、`sed`、`awk`、`grep`、`head`、`tail`、`wc`、`sort`、`uniq` 和 `xargs`。选项和本机工具可能有差异。没有本机目录挂载，不传入宿主环境变量，不提供网络命令、Python 或 JavaScript 执行器。写入文件和 `sed -i` 会报错。每次调用后清空 Shell 变量。

**限制和分页**　`cmd` 最长 32,768 个 UTF-16 代码单元。Shell 执行限时 8 秒，输出上限 16 MiB，过大时请用搜索或选行缩小范围。结果每 100,000 个 UTF-16 代码单元优先按完整行分页，超长单行会拆分。出现续读提示时，保持原参数并传入提示中的 `page`。每次翻页都会检查版本并重新执行命令，讨论变化时分页位置也可能变化。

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

## 升级到 4.0

更新依赖后重新连接 MCP 服务，刷新工具说明和参数。`github-issue-edit` 的补丁格式保持不变。`github-issue-read` 继续使用 `repo`、`issue`、`cmd`、`page`，新增可选的 `refresh`。

- 原先由 Read 自动添加的标题和行号改由命令控制。用 `nl -ba` 或 `rg -n` 查看行号。要对多个文件分别选行，可用 `for` 循环。
- 旧的独立搜索工具、`commentId`、`offset`、`limit` 参数已移除。例如从评论 456 的第 10 行读 5 行，使用 `sed -n '10,14p' comment/456`。

补丁处理移植自 [OpenAI Codex 0.180.0 的 apply-patch](https://github.com/openai/codex/tree/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/apply-patch/src)，无需安装 Codex。相关 [许可](third_party/codex/LICENSE) 和 [修改说明](third_party/codex/NOTICE) 随代码提供。

## 本机维护

使用 Node.js 26 及以上版本，安装支持 `gh api graphql --paginate --slurp` 的 GitHub CLI 并登录。在此目录运行 `npm ci --ignore-scripts` 恢复依赖。用 `node server.ts` 启动 stdio 服务。`npm run check` 检查类型，`npm test` 使用临时目录和模拟的 `gh`，无需本机 `rg`，不会访问 GitHub。

下列用户配置中都已登记 `github-issue`。更换 Node.js 版本并移除原来的可执行文件后，需要同步更新三处的 `command` 和 `env.PATH`。

- Codex 使用 `~/.codex/config.toml`
- Agy 使用 `~/.gemini/config/mcp_config.json`
- OMP 默认配置使用 `~/.omp/agent/mcp.json`
