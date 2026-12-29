/**
 * Ending a session really signals the pid of its terminal and everything below
 * it (`sessions/process-sweep.ts`). A stub terminal with a plausible pid made
 * a test SIGTERM whatever ran under that number: once the test run itself.
 *
 * So a stub's pid must be one no process can have. The convention here is
 * `987_650_000 + n`: above the Linux and macOS maximums, still a valid
 * argument for `process.kill`. (`pid: 1` is fine: the sweep never takes it.)
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const SRC = join(import.meta.dirname, "..")
/** Linux's hard limit (`PID_MAX_LIMIT`); macOS stops at 99 998. */
const MAX_REAL_PID = 4_194_304

/** Literal pids of the stub terminals in `source`: a `pid` with `resize` close after it. */
function stubTerminalPids(source: string): number[] {
  return [...source.matchAll(/\bpid(?:: ?| = )(\d[\d_]*)(?=[^]{0,400}?\bresize\b)/g)].map(m => Number(m[1]!.replaceAll("_", "")))
}

describe("fake pids", () => {
  it("no stub terminal claims a pid a real process can have", () => {
    const found: string[] = []
    let stubs = 0
    for (const file of readdirSync(SRC, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".test.ts") || file.endsWith("fake-pids.test.ts")) continue
      for (const pid of stubTerminalPids(readFileSync(join(SRC, file), "utf8"))) {
        stubs++
        if (pid > 1 && pid <= MAX_REAL_PID) found.push(`${file}: ${pid}`)
      }
    }
    // Guards the scan itself.
    expect(stubs).toBeGreaterThan(20)
    expect(found, "use 987_650_000 + n").toEqual([])
  })

  it("sees a plausible pid in a stub", () => {
    expect(stubTerminalPids("({ pid: 4242, write() {}, resize() {} })")).toEqual([4242])
    expect(stubTerminalPids("(captured, pid = 9_999) => ({ pid, resize() {} })")).toEqual([9999])
  })

  it("the convention names no process", () => {
    expect(() => process.kill(987_654_242, 0)).toThrow(/ESRCH/)
  })
})
