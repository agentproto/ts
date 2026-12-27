import { describe, expect, it } from "vitest"

import { scrubOwnerResult } from "../http/routes/owner-call.js"

describe("scrubOwnerResult", () => {
  it("removes user-info, even one that holds an @", () => {
    expect(scrubOwnerResult({ u: "https://user:p@ss@host.example/x" })).toEqual({ u: "https://host.example/x" })
  })
  it.each(["access_token", "client_secret", "id_token", "api-key", "api_key", "apikey", "X-Amz-Signature", "X-Amz-Security-Token", "X-Amz-Credential", "key", "sig", "auth", "Password"])("removes the value of %s", name => {
    expect(JSON.stringify(scrubOwnerResult({ u: `https://h.example/x?a=1&${name}=VALUE&b=2` }))).not.toContain("VALUE")
  })
  it("uses the last @ of the authority, before the first / ? or #", () => {
    expect(scrubOwnerResult({ u: "https://a:b@c@host.example?x=1" })).toEqual({ u: "https://host.example?x=1" })
    expect(scrubOwnerResult({ u: "https://host.example/p@th?x=1" })).toEqual({ u: "https://host.example/p@th?x=1" })
  })
  it.each([",", ";", "|", " ", ""])("cleans every URL of a string, whatever separates them (%j)", sep => {
    const out = JSON.stringify(scrubOwnerResult({ u: `https://a.example/x${sep}https://u:p@b.example/y?token=1&page=2` }))
    expect(out).not.toMatch(/u:p@|token=1/)
    expect(out).toContain("b.example/y?token=[removed]&page=2")
  })
  it("cleans a URL carried raw in a query value, and one carried percent-encoded", () => {
    const raw = JSON.stringify(scrubOwnerResult({ u: "https://a.example/go?to=https://u:p@b.example/y" }))
    expect(raw).not.toContain("u:p@")
    // a percent-encoded URL in a parameter is decoded, cleaned like any other URL, and encoded again
    const encoded = JSON.stringify(scrubOwnerResult({ u: `https://a.example/go?next=${encodeURIComponent("https://u:p@b.example/y?token=1")}` }))
    expect(encoded).not.toMatch(/u%3Ap%40|u:p@|token%3D1|token=1/)
    expect(encoded).toContain("b.example")
  })
  it("keeps what is not a credential", () => {
    const v = { u: "https://h.example/x?page=2&sort=name&monkey=1" }
    expect(scrubOwnerResult(v)).toEqual(v)
  })
})
