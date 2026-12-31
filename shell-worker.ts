import { parentPort, workerData } from "node:worker_threads"
import { Bash, InMemoryFs, type IFileSystem } from "just-bash"

const { files, cmd }: { files: Record<string, string>; cmd: string } = workerData
const fs = new InMemoryFs(files)
fs.mkdirSync("/comment", { recursive: true })

// Expose only read operations. In particular, do not pass the implementation's
// synchronous write helpers that Bash uses to populate a default /bin and /proc.
const readOnlyError = "只读 Issue 不允许写入，请用 github-issue-edit 提交修改。"
let writeAttempted = false
async function deny(): Promise<never> {
  writeAttempted = true
  throw new Error(readOnlyError)
}
const readonly: IFileSystem = {
  readFile: fs.readFile.bind(fs),
  readFileBuffer: fs.readFileBuffer.bind(fs),
  readFileBytes: fs.readFileBytes.bind(fs),
  exists: fs.exists.bind(fs),
  stat: fs.stat.bind(fs),
  lstat: fs.lstat.bind(fs),
  readdir: fs.readdir.bind(fs),
  readdirWithFileTypes: fs.readdirWithFileTypes.bind(fs),
  getAllPaths: fs.getAllPaths.bind(fs),
  resolvePath: fs.resolvePath.bind(fs),
  readlink: fs.readlink.bind(fs),
  realpath: fs.realpath.bind(fs),
  writeFile: deny, appendFile: deny, mkdir: deny, createExclusive: deny, rm: deny,
  cp: deny, mv: deny, chmod: deny, symlink: deny, link: deny, utimes: deny,
}

const bash = new Bash({
  fs: readonly, cwd: "/",
  // Globs sort filenames lexically. These generated paths preserve GitHub's order.
  env: { HOME: "/", COMMENTS: Object.keys(files).filter(p => p.startsWith("/comment/")).map(p => p.slice(1)).join(" ") },
  // Opt in by name so upgrades cannot expose new commands. The filesystem
  // rejects write modes of otherwise useful commands (e.g. yq -i, sort -o).
  commands: [
    "ls", "pwd", "find", "tree", "stat", "du", "file", "readlink", "basename", "dirname",
    "rg", "grep", "egrep", "fgrep", "cat", "head", "tail", "nl", "wc", "od", "strings",
    "sed", "awk", "cut", "tr", "paste", "join", "rev", "tac", "fold", "column", "expand", "unexpand",
    "sort", "uniq", "comm", "diff", "xargs",
    "jq", "yq", "xan", "sqlite3", "html-to-markdown",
    "base64", "md5sum", "sha1sum", "sha256sum", "gzip", "gunzip", "zcat", "tar",
    "env", "printenv", "hostname", "whoami", "which", "history", "time", "timeout",
    "printf", "echo", "seq", "date", "expr", "true", "false", "help",
  ],
  executionLimitProfile: "hardened",
  executionLimits: { maxExecutionTimeMs: 8_000, maxOutputSize: 16 * 1024 * 1024 },
  defenseInDepth: { processLifetimeIntrinsicHardening: true },
})

const { stdout, stderr, exitCode } = await bash.exec(cmd)
// Some commands translate filesystem errors into a generic "missing file".
if (writeAttempted) throw new Error(readOnlyError)
parentPort!.postMessage({ stdout, stderr, exitCode })
