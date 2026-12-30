/** Throwaway measure: how often is the identity unreadable right after a spawn? Not for merge. */
import { spawn } from "node:child_process"
import { writeSync } from "node:fs"
import { expect, it } from "vitest"

import { fingerprintProcess } from "../../../tunnels/process-identity.js"

it("counts first reads that return nothing", async () => {
  const rounds = process.platform === "linux" ? 400 : 20
  let empty = 0
  let stillEmpty = 0
  for (let i = 0; i < rounds; i++) {
    const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
    const first = fingerprintProcess(c.pid!)
    if (first === null) {
      empty++
      await new Promise(r => setTimeout(r, 50))
      if (fingerprintProcess(c.pid!) === null) stillEmpty++
    }
    const gone = new Promise(r => c.once("exit", r))
    c.kill("SIGKILL")
    await gone
  }
  writeSync(2, `\nREPLAY-MEASURE platform=${process.platform} rounds=${rounds} empty=${empty} stillEmptyAfter50ms=${stillEmpty}\n`)
  expect(stillEmpty).toBe(0)
}, 60_000)
