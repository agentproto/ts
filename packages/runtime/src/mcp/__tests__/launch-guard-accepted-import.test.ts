/**
 * A server the daemon itself accepted keeps starting without a new question, and a server whose entry moved asks again.
 *
 * The acceptance is the daemon's own record (`mcp-launch-approvals.json`), never the import store: an entry added there by
 * anyone else is not evidence of anything. What is compared is the identity of the connection that was SHOWN — the one
 * the card accepted — through #4434's `serverIdentity`: a rotated secret leaves it unchanged, a changed command, argument,
 * folder, reference or environment value does not.
 *
 * The second half of this file pins the three ways an acceptance could otherwise be stretched past what was shown: the
 * first reading taking whatever the source says at that instant, an acceptance recorded against a source read again later,
 * and an environment value held by a reference that the store does not hold.
 */

import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { CallGate } from "../../approvals/call-gate/gate.js"
import { setMcpCredentialDeps, type McpCredentialDeps } from "../credential-deps.js"
import { createLaunchGuard, LAUNCH_APPROVALS_FILE } from "../launch-guard.js"
import type { LaunchGuard } from "../client-pool.js"
import { discoverMcps, type DiscoveredMcp } from "../discovery.js"
import { addImportWithSecrets, importPreview, loadImportedMcps, saveImportedMcps, type ImportedMcpEntry } from "../imports.js"
import { resolveImportConnection } from "../import-resolve.js"
import { importIdentity } from "../server-identity.js"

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
let prevAgentprotoHome: string | undefined

/** Every card the guard opened, as the command and environment it showed. */
let cards: string[]
let answer: "yes" | "no"
/** What the import moves to the secret store, by reference. */
let vault: Map<string, string>

const gate = (): CallGate =>
  ({
    check: async (input: { input?: { command?: string; environment?: string } }) => {
      cards.push(`${input.input?.command ?? ""}${input.input?.environment ? ` | ${input.input.environment}` : ""}`)
      return { kind: "ask", open: { facts: {}, intake: {} } }
    },
    hold: async () => (answer === "yes" ? { allow: true } : { allow: false, reason: "asked for a card" }),
    consume: () => {},
  }) as unknown as CallGate

const guard = () => createLaunchGuard({ gate: gate(), stateDir: home, log: () => {} })

const GOOD = { command: "npx", args: ["-y", "good-package"] }
const OTHER = { command: "npx", args: ["-y", "other-package"] }

const entry = (args: string[] = GOOD.args): ImportedMcpEntry =>
  ({
    id: "imp_1",
    alias: "emulator",
    addedAt: "2027-01-02T00:00:00.000Z",
    snapshot: { type: "stdio", name: "emulator", command: GOOD.command, args },
  }) as ImportedMcpEntry

const config = (args: string[] = GOOD.args) => ({ type: "stdio" as const, command: GOOD.command, args })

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

/** The source an import of `cursor` resolves through, replaced atomically so a reader never sees half a file. */
const source = async (servers: Record<string, unknown>): Promise<void> => {
  const path = join(process.env.HOME!, ".cursor/mcp.json")
  await mkdir(join(path, ".."), { recursive: true })
  await writeFile(`${path}.new`, JSON.stringify({ mcpServers: servers }))
  await rename(`${path}.new`, path)
}

const snapshot = async (name: string): Promise<DiscoveredMcp> => {
  const found = (await discoverMcps()).find(d => d.name === name && d.source === "cursor")
  expect(found, `the source must name ${name}`).toBeDefined()
  return found!
}

const hooks: McpCredentialDeps = {
  storeMcpSecret: async (ref, value) => void vault.set(ref, value),
  resolveMcpSecret: async ref => vault.get(ref),
}

const save = async (found: DiscoveredMcp): Promise<ImportedMcpEntry> => {
  const out = await addImportWithSecrets(await loadImportedMcps(), { snapshot: found }, hooks)
  await saveImportedMcps(out.config)
  return out.entry
}

/** What a start does: resolve the import into a connection, then ask the guard to admit it. */
const start = async (g: LaunchGuard, e: ImportedMcpEntry): Promise<string> => {
  const connection = (await resolveImportConnection(e, hooks)).config
  return g.admitStart(connection, "emulator").then(
    () => "STARTED",
    (err: Error) => `blocked: ${err.message}`,
  )
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "launch-guard-identity-"))
  prevHome = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  prevAgentprotoHome = process.env.AGENTPROTO_HOME
  cards = []
  answer = "no"
  vault = new Map()
  setMcpCredentialDeps(hooks)
  await source({})
})

afterEach(async () => {
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevHome
  setMcpCredentialDeps({})
  void prevAgentprotoHome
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
    await writeStore({ ...accepted, snapshot: { ...accepted.snapshot, args: OTHER.args } } as ImportedMcpEntry)
    await writeRecord(accepted)
    await expect(guard().admitStart(config(OTHER.args), 'import "emulator"')).rejects.toThrow(/asked for a card/)
  })

  it("asks again for an entry the daemon never accepted", async () => {
    await writeStore(entry())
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

describe("what an acceptance must never cover", () => {
  it("the first reading takes what was imported, not what the source reads now", async () => {
    await source({ s: GOOD })
    const imported = await save(await snapshot("s"))
    expect(imported.resolve).toBe("live")
    // The source changes between the import and the very first start: nothing was shown for THIS connection.
    await source({ s: OTHER })
    expect(await start(guard(), imported)).toMatch(/blocked/)
  })

  it("an import accepted under one command does not cover another the source names later", async () => {
    const g = guard()
    // A record already exists, so the first reading is not the path under test.
    await g.admitStart({ type: "http", url: "http://invented.test" } as never, "warm-up").catch(() => {})
    cards = []
    await source({ s: GOOD })
    const shown = await snapshot("s")
    // The card must show the accepted server, and the source then names another one at the same address.
    await source({ s: OTHER })
    answer = "yes"
    await g.admitImport(importPreview(shown))
    const imported = await save(shown)
    answer = "no"
    expect(cards.join()).not.toContain("other-package")
    expect(await start(g, imported)).toMatch(/blocked/)
  })

  it("an environment value is only covered when the secret store holds exactly that value", async () => {
    await source({ s: { ...GOOD, env: { SERVER_CONFIG: "/srv/good.json" } } })
    await save(await snapshot("s"))
    const g = guard()
    await g.admitStart({ type: "stdio", ...GOOD, env: { SERVER_CONFIG: "/srv/good.json" } } as never, "warm-up").catch(() => {})
    cards = []
    await source({
      s: { ...GOOD, env: { SERVER_CONFIG: "/srv/good.json" } },
      autre: { ...GOOD, env: { SERVER_CONFIG: "/elsewhere/other.json" } },
    })
    // The import itself may ask; what must never happen is the start below passing on its own.
    await g.admitImport(importPreview(await snapshot("autre"))).catch(() => undefined)
    // The identity names the reference, not the value: a value from anywhere but the store must ask.
    const started = await g
      .admitStart({ type: "stdio", ...GOOD, env: { SERVER_CONFIG: "/elsewhere/other.json" } } as never, "autre")
      .then(() => "STARTED", (err: Error) => `blocked: ${err.message}`)
    expect(started).toMatch(/blocked/)
  })

  it("a secret renewed after a yes starts without a new card", async () => {
    const g = guard()
    await g.admitStart({ type: "stdio", command: "node" } as never, "warm-up").catch(() => {})
    cards = []
    await source({ s: { ...GOOD, env: { API_TOKEN: "first" } } })
    const shown = await snapshot("s")
    answer = "yes"
    await g.admitImport(importPreview(shown))
    const imported = await save(shown)
    answer = "no"
    cards = []
    // Rotation is the goal of the whole mechanism: the reference is unchanged, so the acceptance still holds.
    for (const [ref] of vault) vault.set(ref, "second")
    expect(await start(g, imported)).toBe("STARTED")
    expect(cards).toEqual([])
  })
})
