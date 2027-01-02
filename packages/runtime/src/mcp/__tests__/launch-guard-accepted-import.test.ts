/**
 * A server the daemon itself accepted keeps starting without a new question, and a server whose entry moved asks again.
 *
 * The acceptance is the daemon's own record (`mcp-launch-approvals.json`), never the import store: an entry added there by
 * anyone else is not evidence of anything. What is compared is the server identity (#4434) written in that record: a
 * rotated secret leaves it unchanged, a changed command, argument, folder or reference does not.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { CallGate } from "../../approvals/call-gate/gate.js"
import { createLaunchGuard, LAUNCH_APPROVALS_FILE } from "../launch-guard.js"
import { importIdentity } from "../server-identity.js"
import type { ImportedMcpEntry } from "../imports.js"

/** Asked means the guard wanted a card: this gate says so by throwing, so "not asked" is the absence of a rejection. */
const refusingIfAsked = {
  check: () => {
    throw new Error("the gate was asked for a card")
  },
  hold: () => {
    throw new Error("the gate was asked for a card")
  },
} as unknown as CallGate

let home: string
let prevHome: string | undefined

const entry = (args: string[] = ["-e", ""]): ImportedMcpEntry => ({
  id: "imp_1",
  alias: "emulator",
  addedAt: "2027-01-02T00:00:00.000Z",
  snapshot: { type: "stdio", name: "emulator", command: process.execPath, args },
} as ImportedMcpEntry)

const config = (args: string[] = ["-e", ""]) => ({ type: "stdio" as const, command: process.execPath, args })

async function writeStore(e: ImportedMcpEntry): Promise<void> {
  await writeFile(join(home, "imported-mcps.json"), JSON.stringify({ version: 1, imports: [e] }))
}

/** The daemon's own record, as it writes it after accepting this import once; the digest is deliberately not the start's. */
async function writeRecord(e: ImportedMcpEntry): Promise<void> {
  const identity = await importIdentity(e)
  expect(identity, "the fixture entry must have a known identity").toBeDefined()
  await writeFile(
    join(home, LAUNCH_APPROVALS_FILE),
    JSON.stringify({ version: 1, approved: [{ digest: "digest-of-an-earlier-reading", label: 'import "emulator"', at: "2027-01-02T00:00:00.000Z", importId: e.id, identity }] }),
  )
  // The first record is written once ever: a record that exists is not rebuilt by `seed()`.
  await writeFile(join(home, "mcp-launch-seeded"), "2027-01-02T00:00:00.000Z\n")
}

const guard = () => createLaunchGuard({ gate: refusingIfAsked, stateDir: home })

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "launch-guard-identity-"))
  prevHome = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
})

afterEach(async () => {
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevHome
  await rm(home, { recursive: true, force: true })
})

describe("an import the daemon accepted once", () => {
  it("starts again without a card, even when the connection no longer reads the same", async () => {
    const e = entry()
    await writeStore(e)
    await writeRecord(e)
    // The digest in the record names an earlier reading of the entry: only the identity can cover this start.
    await expect(guard().admitStart(config(), 'import "emulator"')).resolves.toBeUndefined()
  })

  it("asks again when the entry itself moved", async () => {
    const accepted = entry()
    await writeStore({ ...accepted, snapshot: { ...accepted.snapshot, args: ["-e", "changed"] } } as ImportedMcpEntry)
    await writeRecord(accepted)
    await expect(guard().admitStart(config(["-e", "changed"]), 'import "emulator"')).rejects.toThrow(/asked for a card/)
  })

  it("asks again for an entry the daemon never accepted", async () => {
    const accepted = entry()
    await writeStore(accepted)
    // No record at all: an entry in the store proves nothing.
    await writeFile(join(home, "mcp-launch-seeded"), "2027-01-02T00:00:00.000Z\n")
    await writeFile(join(home, LAUNCH_APPROVALS_FILE), JSON.stringify({ version: 1, approved: [] }))
    await expect(guard().admitStart(config(), 'import "emulator"')).rejects.toThrow(/asked for a card/)
  })

  it("asks again once the entry it named is gone from the store", async () => {
    await writeStore(entry())
    await writeRecord(entry())
    await writeFile(join(home, "imported-mcps.json"), JSON.stringify({ version: 1, imports: [] }))
    await expect(guard().admitStart(config(), 'import "emulator"')).rejects.toThrow(/asked for a card/)
    expect(await readFile(join(home, LAUNCH_APPROVALS_FILE), "utf8")).toBeDefined()
  })
})
