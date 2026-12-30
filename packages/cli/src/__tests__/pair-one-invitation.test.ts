/**
 * One accepted `--host` offer (`devices add`) also serves `pair exec`, and
 * `pair revoke` on the accepting machine removes that machine's half.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { runPair } from "../commands/pair.js"
import { upsertClientPairing, findClientPairing, type ClientPairing } from "../util/client-pairings.js"

vi.mock("../commands/_daemon-helpers.js", async importOriginal => ({
  ...await importOriginal<typeof import("../commands/_daemon-helpers.js")>(),
  discoverDaemon: vi.fn(),
  httpDelete: vi.fn(),
  printNoDaemonError: vi.fn(),
}))

vi.mock("../util/pair-transport.js", async importOriginal => ({
  ...await importOriginal<typeof import("../util/pair-transport.js")>(),
  openPairChannel: vi.fn(),
}))

const helpers = await import("../commands/_daemon-helpers.js")
const discoverDaemon = vi.mocked(helpers.discoverDaemon)
const httpDelete = vi.mocked(helpers.httpDelete)
const openPairChannel = vi.mocked((await import("../util/pair-transport.js")).openPairChannel)

const FP = "0123456789abcdef0123456789abcdef"
const DAEMON = "http://127.0.0.1:1"
const NOT_FOUND = new Error('HTTP 404: {"error":"not_found","message":"no pairing matched"}')
const STAMP = "2026-07-13T00:00:00.000Z"

const record: ClientPairing = {
  fingerprint: FP,
  name: "my-host",
  daemonX25519Pub: "eDI1NTE5cHVi",
  daemonEd25519Pub: "ZWQyNTUxOXB1Yg==",
  rendezvousUrl: "wss://rv.example/v1",
  pairRoot: "cGFpci1yb290LXNlY3JldA==",
  createdAt: STAMP,
  lastSeen: STAMP,
}

let home: string
let prevHome: string | undefined
let stdout: string[]
let stderr: string[]

const addHost = (extra: object = { addedVia: "manual" }) =>
  writeFile(join(home, "hosts.json"), JSON.stringify({ v: 1, hosts: [{ ...record, ...extra }] }))

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agentproto-pair-one-"))
  prevHome = process.env["AGENTPROTO_HOME"]
  process.env["AGENTPROTO_HOME"] = home
  stdout = []
  stderr = []
  discoverDaemon.mockResolvedValue({ found: { url: DAEMON, token: "apt_test" }, stale: [] })
  openPairChannel.mockRejectedValue(new Error("stop after lookup"))
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => (stdout.push(String(chunk)), true))
  vi.spyOn(process.stderr, "write").mockImplementation(chunk => (stderr.push(String(chunk)), true))
})

afterEach(async () => {
  if (prevHome === undefined) delete process.env["AGENTPROTO_HOME"]
  else process.env["AGENTPROTO_HOME"] = prevHome
  vi.restoreAllMocks()
  vi.resetAllMocks()
  await rm(home, { recursive: true, force: true })
})

const exec = (target: string) => runPair(["exec", target, "--", "sessions", "list"])

describe("pair exec target", () => {
  it("uses a client pairing first, and records its use", async () => {
    await upsertClientPairing({ ...record, rendezvousUrl: "wss://client.example/v1" })
    await addHost()
    expect(await exec("my-host")).toBe(1)
    expect(openPairChannel).toHaveBeenCalledWith(
      expect.objectContaining({ rendezvousUrl: "wss://client.example/v1" }),
      { persist: true },
    )
  })

  it.each(["my-host", FP])("falls back to a host added with devices add (%s)", async target => {
    await addHost()
    expect(await exec(target)).toBe(1)
    expect(openPairChannel).toHaveBeenCalledWith(record, { persist: false })
    expect(await findClientPairing(target)).toBeUndefined()
  })

  it("ignores an ended joined host", async () => {
    await addHost({ addedVia: "join", ended: true })
    expect(await exec("my-host")).toBe(2)
    expect(openPairChannel).not.toHaveBeenCalled()
  })

  it("names both stores for an unknown target", async () => {
    await addHost()
    expect(await exec("nobody")).toBe(2)
    expect(stderr.join("")).toContain('no client-side pairing or added host "nobody"')
    expect(openPairChannel).not.toHaveBeenCalled()
  })
})

describe("pair revoke on the accepting machine", () => {
  it("removes the client pairing when the local daemon does not own it", async () => {
    await upsertClientPairing(record)
    httpDelete.mockRejectedValue(NOT_FOUND)
    expect(await runPair(["revoke", "my-host"])).toBe(0)
    await expect(readFile(join(home, "pair-credentials.json"))).rejects.toThrow(/ENOENT/)
    expect(stdout.join("")).toContain("Removed this machine's pairing with my-host")
    expect(stdout.join("")).toContain("agentproto pair revoke <name|fingerprint>")
    expect(stderr.join("")).toBe("")
  })

  it("also removes the added host, through the daemon", async () => {
    await upsertClientPairing(record)
    await addHost()
    httpDelete.mockRejectedValueOnce(NOT_FOUND).mockResolvedValue({})
    expect(await runPair(["revoke", "my-host"])).toBe(0)
    expect(httpDelete).toHaveBeenLastCalledWith(`${DAEMON}/devices/${FP}`, "apt_test")
    expect(await findClientPairing(FP)).toBeUndefined()
  })

  it("removes a host that has no client pairing", async () => {
    await addHost()
    httpDelete.mockRejectedValueOnce(NOT_FOUND).mockResolvedValue({})
    expect(await runPair(["revoke", "my-host"])).toBe(0)
    expect(httpDelete).toHaveBeenLastCalledWith(`${DAEMON}/devices/${FP}`, "apt_test")
  })

  it("still drops the client record when the daemon no longer has the host", async () => {
    await upsertClientPairing(record)
    await addHost()
    httpDelete.mockRejectedValue(NOT_FOUND)
    expect(await runPair(["revoke", "my-host"])).toBe(0)
    expect(await findClientPairing(FP)).toBeUndefined()
  })

  it("keeps the 404 error for an unknown target", async () => {
    httpDelete.mockRejectedValue(NOT_FOUND)
    expect(await runPair(["revoke", "nobody"])).toBe(1)
    expect(stderr.join("")).toContain("HTTP 404")
  })

  it("keeps the local record on any other daemon error", async () => {
    await upsertClientPairing(record)
    httpDelete.mockRejectedValue(new Error("HTTP 401: unauthorized"))
    expect(await runPair(["revoke", "my-host"])).toBe(1)
    expect(await findClientPairing(FP)).toBeDefined()
  })

  it("is unchanged when the local daemon owns the pairing", async () => {
    httpDelete.mockResolvedValue({})
    expect(await runPair(["revoke", "my-host"])).toBe(0)
    expect(httpDelete).toHaveBeenCalledExactlyOnceWith(`${DAEMON}/pairings/my-host`, "apt_test")
    expect(stdout.join("")).toBe('Revoked pairing "my-host".\n')
  })

  it("is unchanged with no daemon: drops the client record only", async () => {
    await upsertClientPairing(record)
    discoverDaemon.mockResolvedValue({ found: null, stale: [] })
    expect(await runPair(["revoke", "my-host"])).toBe(0)
    expect(httpDelete).not.toHaveBeenCalled()
    expect(stdout.join("")).toContain("no daemon was reachable")
    expect(await findClientPairing(FP)).toBeUndefined()
  })

  it("points at a remaining added host when no daemon is reachable", async () => {
    await upsertClientPairing(record)
    await addHost()
    discoverDaemon.mockResolvedValue({ found: null, stale: [] })
    expect(await runPair(["revoke", "my-host"])).toBe(0)
    expect(stdout.join("")).toContain(`agentproto devices revoke ${FP}`)
  })
})
