import assert from "node:assert/strict"
import { chmodSync, copyFileSync, mkdtempDisposableSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { invalidateIssue, loadThread } from "../thread.ts"

test("各讨论空闲 10 分钟自动过期，成功复查续期，失败不续期", async t => {
  // Run loadThread in the test process so the mock clock controls the cache.
  const cwd = process.cwd()
  const dir = mkdtempDisposableSync(join(tmpdir(), "github-issue-cache-"))
  const target = { repo: "demo/project", issue: 7 }
  t.after(() => {
    invalidateIssue(target.repo, target.issue)
    process.chdir(cwd)
    dir.remove()
  })
  process.chdir(dir.path)
  t.mock.property(process, "env", { ...process.env, PATH: dir.path })
  symlinkSync(process.execPath, "node")
  copyFileSync(join(import.meta.dirname, "fake-gh.ts"), "gh.ts")
  chmodSync("gh.ts", 0o700)
  symlinkSync("gh.ts", "gh")
  t.mock.timers.enable({ apis: ["setTimeout"] })

  const minute = 60_000
  const read = () => loadThread(target, t.signal)
  const fixture = { url: "https://github.com/demo/project/issues/7", body: "原内容", comments: [] }
  writeFileSync("thread.json", JSON.stringify(fixture))
  const initial = await read()
  await loadThread({ issue: 7 }, t.signal)
  t.mock.timers.tick(9 * minute)
  assert.equal((await read()).files, initial.files)
  t.mock.timers.tick(minute)
  await loadThread({ issue: 7 }, t.signal) // The default-repo entry expired independently.
  assert.equal((await read()).files, initial.files)

  t.mock.timers.tick(10 * minute - 1)
  writeFileSync("thread.json", JSON.stringify({ error: "offline" }))
  await assert.rejects(read(), /模拟网络故障/)
  t.mock.timers.tick(1)
  writeFileSync("thread.json", JSON.stringify({ ...fixture, body: "同一时间戳的新内容" }))
  const reloaded = await read()
  assert.equal(reloaded.version, initial.version)
  assert.equal(reloaded.files["/body"], "同一时间戳的新内容")
  const requests = readFileSync("calls.jsonl", "utf8").trim().split("\n").map(line => {
    const args: string[] = JSON.parse(line)
    return /\bbody\b/.test(args.find(arg => arg.startsWith("query="))!) ? "全文" : "版本"
  })
  assert.deepEqual(requests, ["全文", "全文", "版本", "全文", "版本", "版本", "全文"])
})
