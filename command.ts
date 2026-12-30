import { execFile } from "node:child_process"

export function gh(
  args: string[],
  signal: AbortSignal,
  input?: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const child = execFile("gh", args, {
      signal, timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
      encoding: "utf8",
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_PAGER: "cat", GH_DEBUG: "", NO_COLOR: "1" },
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout)
      const detail = stderr.trim().slice(0, 1000) || error.code || error.name
      reject(new Error("gh 执行失败：" + detail))
    })
    child.stdin?.on("error", error => {
      if ((error as NodeJS.ErrnoException).code !== "EPIPE") reject(error)
    })
    child.stdin?.end(input)
  })
}
