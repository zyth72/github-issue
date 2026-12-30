import { Worker } from "node:worker_threads"
import { z } from "zod"
import { issueFields } from "./github.ts"
import { loadThread } from "./thread.ts"

export const readInput = z.strictObject({
  ...issueFields,
  cmd: z.string().max(32_768).regex(/^[^\0]+$/).refine(cmd => cmd.trim().length > 0).optional().describe(
    "在当前 Issue 的只读内存 Shell 中执行，默认 nl -ba body。可组合多行、管道和循环。例如 rg -n -C 3 '需求变更'\nsed -n '10,30p;80,120p' body\ncat comment/123 comment/456",
  ),
  page: z.int().positive().optional().describe("结果提示有下一页时，保持原命令并传入提示页码，从 1 开始"),
  refresh: z.boolean().optional().describe("默认会核对正文和所有评论的版本。设为 true 可跳过缓存，强制拉取全文"),
})

type Output = { stdout: string; stderr: string; exitCode: number }

async function execute(files: Record<string, string>, cmd: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const worker = new Worker(new URL("./shell-worker.ts", import.meta.url), {
    workerData: { files, cmd }, env: {}, execArgv: [], stdout: true, stderr: true,
    resourceLimits: { maxOldGenerationSizeMb: 192 },
  })
  const stop = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  function abort() {
    void worker.terminate()
  }
  stop.addEventListener("abort", abort, { once: true })
  try {
    return await new Promise<Output>((resolve, reject) => {
      worker.once("message", resolve)
      worker.once("error", reject)
      worker.once("exit", () => reject(signal.reason ?? new Error(stop.aborted
        ? "只读 Shell 超时，请缩小查询范围。" : "只读 Shell 意外退出。")))
    })
  } finally {
    stop.removeEventListener("abort", abort)
    await worker.terminate()
  }
}

function paginate(url: string, text: string, page: number) {
  const size = 100_000
  const starts = [0]
  let start = 0
  while (start + size < text.length) {
    let end = start + size
    const newline = text.slice(start, end).lastIndexOf("\n")
    if (newline >= 0) end = start + newline + 1
    else if (/[\uD800-\uDBFF\r]/.test(text[end - 1])) end--
    starts.push(end)
    start = end
  }
  if (page > starts.length) throw new Error("页码超出范围，共 " + starts.length + " 页。")
  const next = page < starts.length ? "，保持命令不变并传 page=" + (page + 1) + " 继续" : "（末页）"
  const label = starts.length > 1 ? " · 第 " + page + "/" + starts.length + " 页" + next : ""
  return url + label + "\n" + text.slice(starts[page - 1], starts[page])
}

export async function read(input: z.infer<typeof readInput>, signal: AbortSignal) {
  const { url, files } = await loadThread(input, signal, input.refresh)
  const { stdout, stderr, exitCode } = await execute(files, input.cmd ?? "nl -ba body", signal)
  // A final grep/rg with no matches must not discard output of earlier commands.
  if (exitCode === 1 && !stderr) {
    return paginate(url, stdout || "（无输出，退出码 1，搜索时表示无匹配）", input.page ?? 1)
  }
  const output = stdout + (stderr ? (stdout && !stdout.endsWith("\n") ? "\n" : "") + stderr : "")
  const result = paginate(url, output || "（无输出）", input.page ?? 1)
  if (exitCode !== 0) throw new Error("只读 Shell 退出码 " + exitCode + "\n" + result)
  return result
}
