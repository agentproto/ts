import { Worker } from "node:worker_threads"
import { currentExecDeadline } from "./exec.js"

/**
 * Newest mtime of a list of files, read on a worker thread.
 *
 * A checkout holds tens of thousands of files and a gc plan scans every
 * worktree of the host. `await lstat()` per file keeps the caller's event loop
 * about 90% busy for the whole scan and queues everybody else's fs calls
 * behind it in the shared libuv pool. The daemon runs gc in-process, so the
 * stat loop belongs on another thread.
 *
 * Inlined as source because this package is consumed both as `dist` and as
 * TypeScript source, where a worker file URL would not resolve the same way.
 */
const SCAN_SOURCE = `
const { lstatSync } = require("node:fs")
const { join } = require("node:path")
const { parentPort, workerData } = require("node:worker_threads")
const { root, list, maxFiles } = workerData
let newestMs = null
let files = 0
let truncated = false
let unreadable = false
for (let from = 0; from < list.length; ) {
  let to = list.indexOf("\\0", from)
  if (to === -1) to = list.length
  if (to > from) {
    if (files === maxFiles) { truncated = true; break }
    files++
    try {
      const ms = lstatSync(join(root, list.slice(from, to))).mtimeMs
      if (newestMs === null || ms > newestMs) newestMs = ms
    } catch (err) {
      // Deleted or renamed since the listing carries no signal. Any other error does: the file is there, its age is unknown.
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") unreadable = true
    }
  }
  from = to + 1
}
parentPort.postMessage({ newestMs, files, truncated, unreadable })
`

export interface NewestMtimeResult {
  /** `null` when no listed file exists any more. */
  newestMs: number | null
  files: number
  /** The list is longer than `maxFiles`: the rest was not read. */
  truncated: boolean
  /** At least one file exists but could not be stat'ed. */
  unreadable: boolean
}

/**
 * Stat every path of `list` (NUL-separated, relative to `root`, as `git
 * ls-files -z` prints it). Rejects when the worker fails or when the ambient
 * `withExecDeadline` fires, which also stops the scan.
 */
export function newestMtimeOf(root: string, list: string, maxFiles: number): Promise<NewestMtimeResult> {
  const deadline = currentExecDeadline()
  return new Promise((resolvePromise, reject) => {
    if (deadline?.aborted) return reject(new Error("content scan aborted"))
    const worker = new Worker(SCAN_SOURCE, { eval: true, execArgv: [], workerData: { root, list, maxFiles } })
    const onAbort = (): void => void worker.terminate()
    deadline?.addEventListener("abort", onAbort, { once: true })
    worker.once("message", resolvePromise)
    worker.once("error", reject)
    worker.once("exit", (code) => {
      deadline?.removeEventListener("abort", onAbort)
      // A no-op once the result has arrived.
      reject(new Error(`content scan worker exited early (code ${code})`))
    })
  })
}
