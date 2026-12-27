import { describe, expect, it } from "vitest"

import { scrubOwnerResult } from "../http/routes/owner-call.js"

describe("scrubOwnerResult", () => {
  it("removes user-info, even one that holds an @", () => {
    expect(scrubOwnerResult({ u: "https://user:p@ss@host.example/x" })).toEqual({ u: "https://host.example/x" })
  })
  it.each(["access_token", "client_secret", "id_token", "api-key", "X-Amz-Signature", "auth", "password", "session_id"])("removes the value of %s", name => {
    expect(JSON.stringify(scrubOwnerResult({ u: `https://h.example/x?a=1&${name}=VALUE&b=2` }))).not.toContain("VALUE")
  })
  it("keeps what is not a credential", () => {
    const v = { u: "https://h.example/x?page=2&sort=name" }
    expect(scrubOwnerResult(v)).toEqual(v)
  })
})
