import { z } from "zod"
import { run } from "./command.ts"

const repoName = /^[a-zA-Z0-9_-]+\/(?!\.{1,2}$)[a-zA-Z0-9_.-]+$/

export const issueFields = {
  repo: z.string().regex(repoName).optional().describe("owner/repo，省略时同 gh 默认规则（GH_REPO 或当前仓库）"),
  issue: z.int().positive().describe("单个 Issue 编号"),
}
export const targetFields = {
  ...issueFields,
  commentId: z.int().positive().optional().describe("数字评论 ID（github-issue-rg 的 comment/<ID> 或 #issuecomment-<ID>，非 GraphQL ID）；省略时操作正文"),
}

type Target = z.infer<z.ZodObject<typeof targetFields>>
type Document = { body: string; commentId?: number }
type Thread = { url: string; documents: Document[] }

const markdown = z.string().nullable().transform(text => text ?? "")
const view = z.object({ url: z.string(), body: markdown })
const thread = view.extend({ comments: z.array(view) })
const apiResult = z.object({ html_url: z.string(), body: markdown })

function parseUrl(url: string, target: Target) {
  const { pathname, hash } = new URL(url)
  const match = /^\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(pathname)
  if (!match || !repoName.test(match[1]) || Number(match[2]) !== target.issue ||
      (target.repo && target.repo.toLowerCase() !== match[1].toLowerCase())) {
    throw new Error("返回内容不属于指定仓库和 Issue，请检查 repo、issue 和 commentId。")
  }
  const id = hash ? Number(/^#issuecomment-(\d+)$/.exec(hash)?.[1]) : undefined
  if (id !== undefined && (!Number.isSafeInteger(id) || id < 1)) {
    throw new Error("无法识别评论链接：" + url)
  }
  return { repo: match[1], id }
}

function endpoint(repo: string, target: Target) {
  const resource = target.commentId ? "comments/" + target.commentId : target.issue
  return "repos/" + repo + "/issues/" + resource
}

async function issueView(target: Target, fields: string, signal: AbortSignal) {
  const args = ["issue", "view", String(target.issue), "--json", fields]
  if (target.repo) args.push("--repo", target.repo)
  return JSON.parse(await run("gh", args, signal))
}

export async function loadThread(target: Target, signal: AbortSignal): Promise<Thread> {
  const data = thread.parse(await issueView(target, "url,body,comments", signal))
  const { repo } = parseUrl(data.url, target)
  const comments = data.comments.map(({ url, body }) => {
    const { id } = parseUrl(url, { ...target, repo })
    if (!id) throw new Error("缺少评论 ID。")
    return { body, commentId: id }
  })
  return { url: data.url, documents: [{ body: data.body }, ...comments] }
}

export async function loadTarget(target: Target, signal: AbortSignal) {
  let item
  if (target.commentId) {
    const path = endpoint(target.repo ?? "{owner}/{repo}", target)
    const data = apiResult.parse(JSON.parse(await run("gh", ["api", path], signal)))
    item = { url: data.html_url, body: data.body }
  } else {
    item = view.parse(await issueView(target, "url,body", signal))
  }
  const { repo, id } = parseUrl(item.url, target)
  if (id !== target.commentId) throw new Error("返回的评论 ID 与目标不符。")
  return { ...item, path: endpoint(repo, target) }
}

export async function writeTarget(path: string, body: string, signal: AbortSignal) {
  const args = ["api", "--method", "PATCH", path, "--input", "-"]
  const response = await run("gh", args, signal, JSON.stringify({ body }))
  return apiResult.parse(JSON.parse(response))
}
