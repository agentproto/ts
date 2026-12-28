/**
 * Direct coverage for the session-list table helpers in
 * `commands/sessions/table.ts`: field-list parsing, cell padding and
 * truncation, and the exact bytes `printTable` / `printProjectedTable`
 * write to stdout.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SessionDescriptor } from "@agentproto/runtime"
import {
  pad,
  parseFieldList,
  printProjectedTable,
  printTable,
  truncate,
} from "../commands/sessions/table.js"
import * as sessions from "../commands/sessions.js"
import * as table from "../commands/sessions/table.js"

let out: string
beforeEach(() => {
  out = ""
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    out += String(chunk)
    return true
  })
})
afterEach(() => {
  vi.restoreAllMocks()
})

function session(over: Partial<SessionDescriptor>): SessionDescriptor {
  return {
    id: "s1",
    kind: "agent-cli",
    workspaceSlug: "ws",
    status: "exited",
    startedAt: new Date(Date.now() - 5_000).toISOString(),
    command: "claude",
    ...over,
  } as SessionDescriptor
}

describe("pad / truncate", () => {
  it("pads short strings with spaces and leaves long ones alone", () => {
    expect(pad("ab", 4)).toBe("ab  ")
    expect(pad("abcd", 2)).toBe("abcd")
  })
  it("truncates with an ellipsis that counts toward the width", () => {
    expect(truncate("abcdef", 4)).toBe("abc…")
    expect(truncate("abc", 4)).toBe("abc")
  })
})

describe("parseFieldList", () => {
  it("splits, trims, drops blanks and collapses repeats", () => {
    expect(parseFieldList(" id, status,,id ,kind")).toEqual(["id", "status", "kind"])
    expect(parseFieldList(undefined)).toEqual([])
  })
})

describe("printProjectedTable", () => {
  it("renders the requested columns with '-' for missing and JSON for objects", () => {
    printProjectedTable([{ id: "a", meta: { x: 1 } }, { id: "bbb" }], ["id", "meta"])
    expect(out).toBe(
      "\x1b[2mID   META\x1b[0m\n" + 'a    {"x":1}\n' + "bbb  -\n",
    )
  })
  it("says so when there are no rows", () => {
    printProjectedTable([], ["id"])
    expect(out).toBe("No sessions.\n")
  })
})

describe("printTable", () => {
  it("says so when there are no rows", () => {
    printTable([])
    expect(out).toBe("No sessions.\n")
  })
  it("renders the base columns and hides the optional ones", () => {
    printTable([session({})])
    const lines = out.split("\n")
    expect(lines[0]).toBe(
      "\x1b[2mPIN  ID    KIND       WORKSPACE  STATUS    AGE       COMMAND\x1b[0m",
    )
    expect(lines[1]).toBe(
      "     s1    agent-cli  ws         \x1b[2mexited  \x1b[0m  5s        claude",
    )
  })
  it("shows WORKTREE and QUEUED only when a row needs them, pinned rows first", () => {
    printTable([
      session({ id: "a", worktreePath: "/x/wt-one", queuedPrompts: 2 }),
      session({ id: "b", pinned: true }),
    ])
    const lines = out.split("\n")
    expect(lines[0]).toContain("WORKTREE")
    expect(lines[0]).toContain("QUEUED")
    expect(lines[1]!.startsWith("●    b")).toBe(true)
    expect(lines[2]).toContain("wt-one")
    expect(lines[2]).toContain("\x1b[33m2 queued\x1b[0m")
  })
})

describe("re-exports", () => {
  it("sessions.ts still exposes the same functions", () => {
    for (const name of [
      "attachMode",
      "decodeWatchKey",
      "isStaleRunning",
      "isTerminalSession",
      "provisioningLabel",
      "sessionRowLabel",
      "sortPinnedFirst",
      "statusBadge",
      "statusColour",
      "statusLabel",
      "terminalKindMark",
    ] as const) {
      expect(sessions[name]).toBe(table[name])
    }
  })
})

describe("printTable OUT/S", () => {
  /** A row plus the derived throughput block the daemon serves on it. */
  const rateRow = (id: string, outputTokensPerSec?: number): table.SessionRow => ({
    ...session({ id }),
    ...(outputTokensPerSec !== undefined ? { speed: { outputTokensPerSec } } : {}),
  })

  it("adds the column only when a row carries a measured generation rate", () => {
    printTable([rateRow("s_plain")])
    expect(out).not.toContain("OUT/S")

    out = ""
    printTable([rateRow("s_timed", 126.6)])
    expect(out).toContain("OUT/S")
    expect(out).toContain("126.6")
  })

  it("renders an untimed row's cell as a dash, never as 0", () => {
    printTable([rateRow("s_timed", 25.8), rateRow("s_untimed")])
    const lines = out.split("\n")
    const timed = lines.find(line => line.includes("s_timed")) ?? ""
    const untimed = lines.find(line => line.includes("s_untimed")) ?? ""
    expect(timed).toContain("25.8")
    expect(untimed).toContain("-")
    expect(untimed).not.toContain("0.0")
  })
})
