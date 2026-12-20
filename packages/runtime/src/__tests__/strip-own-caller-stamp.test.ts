import { describe, expect, it } from "vitest"
import { stripOwnCallerStamp } from "../lifecycle/continue-fresh.js"
import { stampDaemonCallerSessionId } from "../spawn/session-spawn/mcp-mounts.js"
import { CALLER_SESSION_ID_HEADER, type SessionDescriptor } from "../sessions/sessions.js"

type Servers = NonNullable<SessionDescriptor["mcpServers"]>

const PREV = "sess_prev"
const BASE = "http://127.0.0.1:4000/mcp"

function mount(entry: Record<string, unknown>): Servers {
  return [{ name: "agentproto", transport: "http", ...entry }] as unknown as Servers
}

describe("stripOwnCallerStamp", () => {
  it("strips a header-only identity stamp with a matching query", () => {
    const out = stripOwnCallerStamp(
      mount({ ref: `${BASE}?callerSessionId=${PREV}`, headers: { [CALLER_SESSION_ID_HEADER]: PREV } }),
      PREV,
    )!
    expect(out[0]!.ref).toBe(BASE)
    expect(out[0]!.headers).toBeUndefined()
  })

  it("strips a header-only identity stamp when the query is absent", () => {
    const out = stripOwnCallerStamp(
      mount({ ref: BASE, headers: { [CALLER_SESSION_ID_HEADER]: PREV } }),
      PREV,
    )!
    expect(out[0]!.ref).toBe(BASE)
    expect(out[0]!.headers).toBeUndefined()
  })

  it("strips our header but keeps a foreign query pin", () => {
    const out = stripOwnCallerStamp(
      mount({ ref: `${BASE}?callerSessionId=sess_other`, headers: { [CALLER_SESSION_ID_HEADER]: PREV } }),
      PREV,
    )!
    expect(out[0]!.ref).toBe(`${BASE}?callerSessionId=sess_other`)
    expect(out[0]!.headers).toBeUndefined()
  })

  it("strips our header and keeps other headers", () => {
    const out = stripOwnCallerStamp(
      mount({
        ref: `${BASE}?callerSessionId=${PREV}`,
        headers: { [CALLER_SESSION_ID_HEADER]: PREV, authorization: "Bearer x" },
      }),
      PREV,
    )!
    expect(out[0]!.ref).toBe(BASE)
    expect(out[0]!.headers).toEqual({ authorization: "Bearer x" })
  })

  it("keeps a foreign identity header", () => {
    const entry = mount({ ref: BASE, headers: { [CALLER_SESSION_ID_HEADER]: "sess_other" } })
    const out = stripOwnCallerStamp(entry, PREV)!
    expect(out[0]!.headers).toEqual({ [CALLER_SESSION_ID_HEADER]: "sess_other" })
  })

  it("strips a query-only stamp (regression)", () => {
    const out = stripOwnCallerStamp(mount({ ref: `${BASE}?callerSessionId=${PREV}` }), PREV)!
    expect(out[0]!.ref).toBe(BASE)
    expect(out[0]!.headers).toBeUndefined()
  })

  it("strips a path-carried identity stamp and preserves the rest of the query, then re-stamps for a new session", () => {
    const out = stripOwnCallerStamp(
      mount({
        ref: `${BASE}/caller/${PREV}?callerSessionId=${PREV}&deferred=1`,
        headers: { [CALLER_SESSION_ID_HEADER]: PREV },
      }),
      PREV,
    )!
    expect(out[0]!.ref).toBe(`${BASE}?deferred=1`)
    expect(out[0]!.headers).toBeUndefined()

    const restamped = stampDaemonCallerSessionId(out, {
      daemonMcpUrl: BASE,
      callerSessionId: "sess_next",
    })!
    expect(restamped[0]!.ref).toContain("/mcp/caller/sess_next")
    expect(restamped[0]!.ref).toContain("callerSessionId=sess_next")
    expect(restamped[0]!.ref).toContain("deferred=1")
    expect(restamped[0]!.headers?.[CALLER_SESSION_ID_HEADER]).toBe("sess_next")
  })

  it("strips the header even when the ref is not a parseable URL", () => {
    const out = stripOwnCallerStamp(
      mount({ ref: "not a url", headers: { [CALLER_SESSION_ID_HEADER]: PREV } }),
      PREV,
    )!
    expect(out[0]!.ref).toBe("not a url")
    expect(out[0]!.headers).toBeUndefined()
  })
})

describe("stripOwnCallerStamp - imported passthrough mounts", () => {
  const IMPORTED = `${BASE}/imported/imp1`

  it("strips our query and header from an imported mount so the spawn re-stamps it", () => {
    const out = stripOwnCallerStamp(
      mount({
        ref: `${IMPORTED}?callerSessionId=${PREV}`,
        headers: { [CALLER_SESSION_ID_HEADER]: PREV },
      }),
      PREV,
    )!
    expect(out[0]!.ref).toBe(IMPORTED)
    expect(out[0]!.headers).toBeUndefined()
  })

  it("keeps a foreign pin on an imported mount", () => {
    const entry = mount({ ref: `${IMPORTED}?callerSessionId=sess_other` })
    const out = stripOwnCallerStamp(entry, PREV)!
    expect(out[0]!.ref).toBe(`${IMPORTED}?callerSessionId=sess_other`)
  })
})
