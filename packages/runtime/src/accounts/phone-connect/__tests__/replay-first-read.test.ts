/** Throwaway measure: how often is the identity unreadable right after a spawn, on a busy machine? Not for merge. */
import { spawn, type ChildProcess } from "node:child_process"
import { readFileSync, writeSync } from "node:fs"
import { cpus } from "node:os"
import { expect, it } from "vitest"

import { fingerprintProcess, isPidAlive } from "../../../tunnels/process-identity.js"

const raw = (pid: number): string => {
  try {
    return `bytes=${readFileSync(`/proc/${pid}/cmdline`).length}`
  } catch (err) {
    return (err as NodeJS.ErrnoException).code ?? "error"
  }
}

it.each([0, 2])("counts first reads that return nothing, with %i busy process(es) per core", async load => {
  const busy: ChildProcess[] = []
  for (let i = 0; i < load * cpus().length; i++) busy.push(spawn(process.execPath, ["-e", "for (;;) {}"], { stdio: "ignore" }))
  let rounds = 0
  let empty = 0
  let dead = 0
  let stillEmpty = 0
  const after: Record<string, number> = {}
  const end = Date.now() + (process.platform === "linux" ? 45_000 : 2_000)
  try {
    while (Date.now() < end) {
      rounds++
      const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
      const first = fingerprintProcess(c.pid!)
      if (first === null) {
        const seen = raw(c.pid!)
        empty++
        after[seen] = (after[seen] ?? 0) + 1
        if (!isPidAlive(c.pid!)) dead++
        await new Promise(r => setTimeout(r, 50))
        if (fingerprintProcess(c.pid!) === null) stillEmpty++
      }
      const gone = new Promise(r => c.once("exit", r))
      c.kill("SIGKILL")
      await gone
    }
  } finally {
    for (const b of busy) b.kill("SIGKILL")
  }
  writeSync(2, `\nREPLAY-MEASURE platform=${process.platform} cores=${cpus().length} load=${load} rounds=${rounds} empty=${empty} dead=${dead} stillEmptyAfter50ms=${stillEmpty} nextRead=${JSON.stringify(after)}\n`)
  expect(rounds).toBeGreaterThan(0)
}, 90_000)
