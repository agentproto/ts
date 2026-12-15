import { afterEach, describe, expect, it, vi } from "vitest"
import { callSudoAuthority } from "../authority-client.js"
import { sudoResultSchema } from "../contract.js"

const token = "t".repeat(43)
const authority = { url: "https://authority.test/", tokenEnv: "SUDO_AUTHORITY_TOKEN" }
const id = "123e4567-e89b-12d3-a456-426614174000"
const status = { id, target: "pc" }
const pkg = { operation: "install" as const, id: "Git.Git", source: "winget" as const, version: "2.51.0" }
const receipt = { ok: true as const, id, machine: "pc", package: pkg }

function respond(body: unknown, ok = true) {
  const fetch = vi.fn(async () => new Response(JSON.stringify(body), {
    status: ok ? 200 : 503, headers: { "content-type": "application/json" },
  }))
  vi.stubGlobal("fetch", fetch)
  return fetch
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe("callSudoAuthority", () => {
  it("delivers the signed ticket to the caller and to the broker projection", async () => {
    vi.stubEnv("SUDO_AUTHORITY_TOKEN", token)
    respond({ ...receipt, status: "ticket_issued", ticket: "payload.signature" })
    expect(await callSudoAuthority(authority, "status", status, "alice"))
      .toEqual({ ...receipt, status: "ticket_issued", ticket: "payload.signature" })

    const project = vi.fn(async (value, envelope) => ({ ...value, status: envelope ? "queued" : "expired" }))
    expect(await callSudoAuthority(authority, "status", status, "alice", project))
      .toMatchObject({ status: "queued" })
    expect(project).toHaveBeenCalledWith(expect.objectContaining({ status: "ticket_issued" }), "payload.signature")
  })

  it("never forwards a ticket the authority did not issue on a ticket_issued status", async () => {
    vi.stubEnv("SUDO_AUTHORITY_TOKEN", token)
    respond({ ...receipt, status: "pending", ticket: "payload.signature" })
    expect(await callSudoAuthority(authority, "status", status, "alice"))
      .toEqual({ ...receipt, status: "pending", ticket: undefined })
  })

  it("rejects a receipt for another machine, id or package", async () => {
    vi.stubEnv("SUDO_AUTHORITY_TOKEN", token)
    respond({ ...receipt, machine: "other", status: "pending" })
    expect(await callSudoAuthority(authority, "status", status, "alice"))
      .toEqual({ ok: false, error: "authority_unavailable" })
    respond({ ...receipt, id: "123e4567-e89b-12d3-a456-426614174001", status: "pending" })
    expect(await callSudoAuthority(authority, "status", status, "alice"))
      .toEqual({ ok: false, error: "authority_unavailable" })
    respond({ ...receipt, package: { ...pkg, version: "2.52.0" }, status: "pending" })
    expect(await callSudoAuthority(authority, "request", { ...pkg, target: "pc" }, "alice"))
      .toEqual({ ok: false, error: "authority_unavailable" })
  })

  it("refuses an insecure or malformed target before dialling it", async () => {
    vi.stubEnv("SUDO_AUTHORITY_TOKEN", token)
    const fetch = respond({ ...receipt, status: "pending" })
    for (const url of ["http://authority.test/", "https://authority.test/path", "https://user:pass@authority.test/", "not a url"]) {
      expect(await callSudoAuthority({ ...authority, url }, "status", status, "alice"))
        .toEqual({ ok: false, error: "authority_unavailable" })
    }
    vi.stubEnv("SUDO_AUTHORITY_TOKEN", "short")
    expect(await callSudoAuthority(authority, "status", status, "alice"))
      .toEqual({ ok: false, error: "authority_unavailable" })
    expect(fetch).not.toHaveBeenCalled()
  })

  it("maps a non-200 or malformed answer to authority_unavailable", async () => {
    vi.stubEnv("SUDO_AUTHORITY_TOKEN", token)
    respond({ ...receipt, status: "pending" }, false)
    expect(await callSudoAuthority(authority, "status", status, "alice"))
      .toEqual({ ok: false, error: "authority_unavailable" })
    respond({ ...receipt, status: "not-a-status" })
    expect(await callSudoAuthority(authority, "status", status, "alice"))
      .toEqual({ ok: false, error: "authority_unavailable" })
  })
})

describe("sudoResultSchema", () => {
  it("keeps the ticket on the ok variant and bounds its size", () => {
    expect(sudoResultSchema.parse({ ...receipt, status: "ticket_issued", ticket: "payload.signature" }))
      .toMatchObject({ ticket: "payload.signature" })
    expect(sudoResultSchema.safeParse({ ...receipt, status: "ticket_issued", ticket: "x".repeat(8193) }).success)
      .toBe(false)
  })
})
