import { afterEach, describe, expect, it, vi } from "vitest"
import { createSudoService } from "../service.js"
import { profilesExposingTool } from "../../tools/tool-profiles.js"

const pkg = { operation: "install", id: "Git.Git", source: "winget", version: "2.51.0" }
const fingerprint = "12".repeat(16)
const input = { ...pkg, target: "local" }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe("sudo requests", () => {
  it("opts in explicitly and checks the exact package tuple and caller", async () => {
    const off = createSudoService(undefined)
    expect(await off.call("request", input, "alice")).toEqual({ ok: false, error: "sudo_disabled" })
    const service = createSudoService({ machine: "pc", packages: [pkg], agents: ["trusted-agent"] })
    expect(service.admitsAgent("other-agent")).toBe(false)
    expect(service.admitsAgent("trusted-agent")).toBe(true)
    expect(profilesExposingTool("sudo_request")).toEqual(["sudo"])
    expect(await service.call("request", { ...input, command: "winget" }, "alice"))
      .toEqual({ ok: false, error: "invalid_input" })
    expect(await service.call("request", { ...input, version: "2.52.0" }, "alice"))
      .toEqual({ ok: false, error: "package_not_allowed" })
    const receipt = await service.call("request", input, "alice")
    expect(receipt).toMatchObject({ ok: true, status: "registered", machine: "pc", package: pkg })
    if (!receipt.ok) throw new Error(receipt.error)
    const query = { target: "local", id: receipt.id }
    expect(await service.call("status", query, "alice")).toEqual(receipt)
    expect(await service.call("status", query, "bob")).toEqual({ ok: false, error: "request_not_found" })
  })

  it("refuses an older peer without registering the request locally", async () => {
    const forwardHttp = vi.fn(async () => ({ status: 404, headers: {}, body: new Uint8Array() }))
    const service = createSudoService({
      machine: "desk", packages: [pkg], incomingPeers: [fingerprint], peers: [{ machine: "pc", fingerprint }],
    }, { forwardHttp })
    expect(await service.call("request", { ...pkg, target: "pc" }, "alice"))
      .toEqual({ ok: false, error: "unsupported_peer_capability" })
    expect(forwardHttp).toHaveBeenCalledOnce()
    expect(forwardHttp).toHaveBeenCalledWith(fingerprint, expect.objectContaining({ path: "/sudo/v1/peer/request" }))
    expect(await service.call("request", { ...pkg, target: "local" }, "peer:" + fingerprint, fingerprint))
      .toEqual({ ok: false, error: "wrong_machine" })
  })

  it("maps a configured channel to the named machine and checks the returned operation", async () => {
    const target = createSudoService({ machine: "pc", packages: [pkg], incomingPeers: [fingerprint] })
    const reply = await target.call("request", { ...pkg, target: "pc" }, "peer:" + fingerprint, fingerprint)
    const forwardHttp = vi.fn(async () => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify(reply)) }))
    const service = createSudoService({ machine: "desk", peers: [{ machine: "pc", fingerprint }] }, { forwardHttp })
    expect(await service.call("request", { ...pkg, target: "pc" }, "alice")).toEqual(reply)
    expect(await service.call("request", { ...pkg, target: "pc", version: "2.52.0" }, "alice"))
      .toEqual({ ok: false, error: "peer_unavailable" })
  })

  it("routes status through the authority and surfaces the issued ticket", async () => {
    vi.stubEnv("SUDO_AUTHORITY_TOKEN", "t".repeat(43))
    const id = "123e4567-e89b-12d3-a456-426614174000"
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      ok: true, id, machine: "pc", status: "ticket_issued", ticket: "payload.signature", package: pkg,
    }), { status: 200 })))
    const authority = { url: "https://authority.test/", tokenEnv: "SUDO_AUTHORITY_TOKEN" }
    const service = createSudoService({ machine: "pc", authority })
    expect(await service.call("status", { id, target: "local" }, "alice"))
      .toMatchObject({ ok: true, status: "ticket_issued", ticket: "payload.signature" })
    const brokered = createSudoService({ machine: "pc", broker: "windows", authority })
    expect(await brokered.call("status", { id, target: "local" }, "alice"))
      .toEqual({ ok: false, error: "broker_unavailable" })
>>>>>>> c8edea6a9 (Deliver the signed sudo ticket to the caller and document the authority)
