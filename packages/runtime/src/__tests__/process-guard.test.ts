import { describe, it, expect, vi } from "vitest"
import {
  createCrashGuardHandlers,
  isBenignSocketOptionError,
  reapOrphanedProcessGroup,
  type ProcessGroupRow,
} from "../process-guard.js"

function benignError(): Error {
  const err = new Error("setTypeOfService EINVAL") as NodeJS.ErrnoException
  err.syscall = "setTypeOfService"
  err.code = "EINVAL"
  return err
}

describe("isBenignSocketOptionError", () => {
  it("recognises the undici setTypeOfService failure by syscall", () => {
    expect(isBenignSocketOptionError(benignError())).toBe(true)
  })

  it("recognises it by message when the error carries no syscall", () => {
    expect(isBenignSocketOptionError(new Error("setTypeOfService EINVAL"))).toBe(true)
  })

  it("does not treat other errors as benign", () => {
    expect(isBenignSocketOptionError(new Error("boom"))).toBe(false)
    const einval = new Error("bad argument") as NodeJS.ErrnoException
    einval.code = "EINVAL"
    expect(isBenignSocketOptionError(einval)).toBe(false)
    expect(isBenignSocketOptionError("boom")).toBe(false)
  })
})

describe("createCrashGuardHandlers", () => {
  it("keeps the process alive on a benign setTypeOfService EINVAL", () => {
    const cleanup = vi.fn()
    const exit = vi.fn()
    const log = vi.fn()
    const { onUncaughtException } = createCrashGuardHandlers({ cleanup, exit, log })

    onUncaughtException(benignError())

    expect(log).toHaveBeenCalledOnce()
    expect(String(log.mock.calls[0]?.[0])).toContain("setTypeOfService")
    expect(cleanup).not.toHaveBeenCalled()
    expect(exit).not.toHaveBeenCalled()
  })

  it("runs the sync cleanup and exits non-zero on any other error", () => {
    const cleanup = vi.fn()
    const exit = vi.fn()
    const log = vi.fn()
    const { onUncaughtException } = createCrashGuardHandlers({ cleanup, exit, log })

    onUncaughtException(new Error("real bug"))

    expect(log).toHaveBeenCalledOnce()
    expect(cleanup).toHaveBeenCalledOnce()
    expect(exit).toHaveBeenCalledWith(1)
  })

  it("logs an unhandled rejection without exiting", () => {
    const cleanup = vi.fn()
    const exit = vi.fn()
    const log = vi.fn()
    const { onUnhandledRejection } = createCrashGuardHandlers({ cleanup, exit, log })

    onUnhandledRejection(new Error("rejected"))

    expect(log).toHaveBeenCalledOnce()
    expect(String(log.mock.calls[0]?.[0])).toContain("unhandledRejection")
    expect(cleanup).not.toHaveBeenCalled()
    expect(exit).not.toHaveBeenCalled()
  })
})

describe("reapOrphanedProcessGroup", () => {
  const BOOT = 1_700_000_040_000
  const rows: ProcessGroupRow[] = [
    { pid: 501, ppid: 1, pgid: 900 }, // match: orphan in the recorded group
    { pid: 502, ppid: 1, pgid: 901 }, // another group
    { pid: 503, ppid: 42, pgid: 900 }, // still parented to a live process
    { pid: 504, ppid: 1, pgid: 900 }, // the running daemon itself
    { pid: 505, ppid: 1, pgid: 900 }, // dead already
  ]

  it("kills only orphans of the recorded group", () => {
    const killed: Array<[number, NodeJS.Signals]> = []
    const reaped = reapOrphanedProcessGroup(
      { pid: 400, pgid: 900, bootTimeMs: BOOT },
      {
        listProcesses: () => rows,
        isAlive: pid => pid !== 400 && pid !== 505,
        currentPid: 504,
        currentPgid: 902,
        currentBootTimeMs: BOOT,
        kill: (pid, signal) => {
          killed.push([pid, signal])
          return true
        },
        log: () => {},
      },
    )

    expect(reaped).toEqual([501])
    expect(killed).toEqual([[501, "SIGKILL"]])
  })

  it("does nothing while the recorded daemon is still alive", () => {
    const kill = vi.fn(() => true)
    const reaped = reapOrphanedProcessGroup(
      { pid: 400, pgid: 900, bootTimeMs: BOOT },
      {
        listProcesses: () => rows,
        isAlive: () => true,
        currentPid: 504,
        currentPgid: 902,
        currentBootTimeMs: BOOT,
        kill,
        log: () => {},
      },
    )
    expect(reaped).toEqual([])
    expect(kill).not.toHaveBeenCalled()
  })

  it("refuses to reap when the recorded group is the running daemon's group", () => {
    const kill = vi.fn(() => true)
    const reaped = reapOrphanedProcessGroup(
      { pid: 400, pgid: 900, bootTimeMs: BOOT },
      {
        listProcesses: () => rows,
        isAlive: pid => pid !== 400 && pid !== 505,
        currentPid: 504,
        currentPgid: 900,
        currentBootTimeMs: BOOT,
        kill,
        log: () => {},
      },
    )
    expect(reaped).toEqual([])
    expect(kill).not.toHaveBeenCalled()
  })

  it("does not reap a record from a different boot, even in the same group", () => {
    const kill = vi.fn(() => true)
    const log = vi.fn()
    const reaped = reapOrphanedProcessGroup(
      { pid: 400, pgid: 900, bootTimeMs: BOOT },
      {
        listProcesses: () => rows,
        isAlive: pid => pid !== 400 && pid !== 505,
        currentPid: 504,
        currentPgid: 902,
        // One minute later than the record: the machine rebooted, so the
        // recorded group may name unrelated processes whose old leader died.
        currentBootTimeMs: BOOT + 60_000,
        kill,
        log,
      },
    )
    expect(reaped).toEqual([])
    expect(kill).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledOnce()
    expect(String(log.mock.calls[0]?.[0])).toContain("differs from the current boot")
  })

  it("does not reap a record with no boot time", () => {
    const kill = vi.fn(() => true)
    const log = vi.fn()
    const reaped = reapOrphanedProcessGroup(
      { pid: 400, pgid: 900 },
      {
        listProcesses: () => rows,
        isAlive: pid => pid !== 400 && pid !== 505,
        currentPid: 504,
        currentPgid: 902,
        currentBootTimeMs: BOOT,
        kill,
        log,
      },
    )
    expect(reaped).toEqual([])
    expect(kill).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledOnce()
    expect(String(log.mock.calls[0]?.[0])).toContain("has no boot time")
  })
})
