import { z } from "zod"
import { gh } from "./command.ts"
import { type Issue, parseUrl } from "./github.ts"

const revisionFields = z.object({
  id: z.string().min(1),
  updatedAt: z.iso.datetime(),
  lastEditedAt: z.iso.datetime().nullable(),
})
const document = revisionFields.extend({
  url: z.url(),
  body: z.string().nullable().optional(),
})
const page = z.object({
  errors: z.array(z.unknown()).max(0).optional(),
  data: z.object({
    viewer: z.object({ id: z.string().min(1) }),
    repository: z.object({
      issue: document.extend({
        comments: z.object({
          totalCount: z.int().nonnegative(),
          pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
          nodes: z.array(document.partial({ url: true })),
        }),
      }),
    }),
  }),
})

function revision({ id, updatedAt, lastEditedAt }: z.infer<typeof revisionFields>) {
  return [id, updatedAt, lastEditedAt]
}

async function fetchThread(target: Issue, full: boolean, signal: AbortSignal) {
  // gh paginates the one comments connection. Only the fixed selection changes,
  // repository names and the issue number are always GraphQL variables.
  const fields = "id updatedAt lastEditedAt"
  const query = `query($owner: String!, $repo: String!, $number: Int!, $endCursor: String) {
    viewer { id }
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        url ${fields}${full ? " body" : ""}
        comments(first: 100, after: $endCursor) {
          totalCount
          pageInfo { hasNextPage endCursor }
          nodes { ${fields}${full ? " url body" : ""} }
        }
      }
    }
  }`
  const [owner, repo] = target.repo?.split("/") ?? ["{owner}", "{repo}"]
  const flag = target.repo ? "-f" : "-F"
  const response = await gh(["api", "graphql", "--paginate", "--slurp", flag, "owner=" + owner,
    flag, "repo=" + repo, "-F", "number=" + target.issue, "-f", "query=" + query], signal)
  const pages = z.array(page).min(1).safeParse(JSON.parse(response))
  if (!pages.success) throw new Error("GitHub 返回的 Issue 或评论数据不完整，请检查仓库、编号和权限。")

  const { viewer, repository: { issue } } = pages.data[0].data
  const parsed = parseUrl(issue.url, target)
  if (parsed.id !== undefined) throw new Error("返回的 Issue 链接包含意外的评论 ID。")
  const files: Record<string, string> = {}
  const revisions = [revision(issue)]
  function collect(path: string, body: string | null | undefined) {
    if (body === undefined) throw new Error("GitHub 未返回 " + path + " 的内容。")
    files[path] = body ?? ""
  }
  if (full) collect("/body", issue.body)
  const seen = new Set<string>()
  for (const [i, { data }] of pages.data.entries()) {
    const current = data.repository.issue
    const { pageInfo, totalCount, nodes } = current.comments
    if (data.viewer.id !== viewer.id || current.url !== issue.url ||
        current.id !== issue.id || current.updatedAt !== issue.updatedAt || current.lastEditedAt !== issue.lastEditedAt ||
        current.body !== issue.body || totalCount !== issue.comments.totalCount ||
        pageInfo.hasNextPage !== (i + 1 < pages.data.length) || (pageInfo.hasNextPage && !pageInfo.endCursor)) {
      throw new Error("分页期间 Issue 或评论发生变化，请重新读取。")
    }
    for (const comment of nodes) {
      if (seen.has(comment.id)) throw new Error("GitHub 返回了重复评论，请重新读取。")
      seen.add(comment.id)
      revisions.push(revision(comment))
      if (!full) continue
      if (!comment.url) throw new Error("GitHub 未返回评论链接。")
      const { id } = parseUrl(comment.url, { repo: parsed.repo, issue: target.issue })
      if (!id || comment.url !== issue.url + "#issuecomment-" + id || Object.hasOwn(files, "/comment/" + id)) {
        throw new Error("评论链接无效、重复或不属于当前 Issue。")
      }
      collect("/comment/" + id, comment.body)
    }
  }
  if (seen.size !== issue.comments.totalCount) throw new Error("GitHub 返回的评论数不完整，请重新读取。")
  return { url: issue.url, files, version: JSON.stringify([viewer.id, issue.url, revisions]) }
}

type Snapshot = Awaited<ReturnType<typeof fetchThread>>
type Pending = { controller: AbortController; result: Promise<Snapshot>; readers: number }
const pending = new Map<string, Pending>()
const cache = new Map<string, { snapshot: Snapshot; bytes: number; timer: NodeJS.Timeout }>()
const maxBytes = 32 * 1024 * 1024
const idleTimeoutMs = 10 * 60_000
let bytes = 0

function keyOf({ repo, issue }: Issue) {
  return (repo?.toLowerCase() ?? "") + "#" + issue
}

function remove(key: string) {
  const entry = cache.get(key)
  if (!entry) return
  clearTimeout(entry.timer)
  bytes -= entry.bytes
  cache.delete(key)
}

// Reinsert on a verified hit to renew both the idle deadline and LRU order.
function remember(key: string, snapshot: Snapshot, size: number) {
  remove(key)
  if (size > maxBytes) return
  while (cache.size >= 32 || bytes + size > maxBytes) remove(cache.keys().next().value!)
  const timer = setTimeout(() => remove(key), idleTimeoutMs).unref()
  cache.set(key, { snapshot, bytes: size, timer })
  bytes += size
}

// Called even when a PATCH acknowledgement is lost. A concurrent pre-edit read
// may finish, but must never put its old snapshot back in the cache.
export function invalidateIssue(repo: string, issue: number) {
  for (const key of [keyOf({ repo, issue }), keyOf({ issue })]) {
    pending.delete(key)
    remove(key)
  }
}

async function checkThread(target: Issue, signal: AbortSignal, refresh: boolean) {
  const key = keyOf(target)
  const cached = cache.get(key)
  if (cached && !refresh) {
    const metadata = await fetchThread(target, false, signal)
    if (metadata.version === cached.snapshot.version && cache.get(key) === cached) {
      remember(key, cached.snapshot, cached.bytes)
      return cached.snapshot
    }
  }
  const current = await fetchThread(target, true, signal)
  if (pending.get(key)?.controller.signal === signal) {
    const size = Buffer.byteLength(current.version) +
      Object.values(current.files).reduce((sum, body) => sum + Buffer.byteLength(body), 0)
    remember(key, current, size)
  }
  return current
}

// Simultaneous reads share the GitHub request, never a shell or cancellation.
export async function loadThread(target: Issue, signal: AbortSignal, refresh = false) {
  signal.throwIfAborted()
  const key = keyOf(target)
  let request = pending.get(key)
  if (!request || refresh) {
    const controller = new AbortController()
    request = { controller, result: checkThread(target, controller.signal, refresh), readers: 0 }
    pending.set(key, request)
  }
  request.readers++
  const cancelled = Promise.withResolvers<never>()
  const abort = () => cancelled.reject(signal.reason)
  signal.addEventListener("abort", abort, { once: true })
  try {
    return await Promise.race([request.result, cancelled.promise])
  } finally {
    signal.removeEventListener("abort", abort)
    if (--request.readers === 0) {
      if (pending.get(key) === request) pending.delete(key)
      request.controller.abort()
    }
  }
}
