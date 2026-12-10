import { describe, expect, it } from "vitest"
import { defineSecrets } from "../../define-secrets.js"

const v2 = (extra: Record<string, unknown> = {}) =>
  ({
    id: "demo-secrets",
    schema: "secrets/v2",
    secrets: [
      {
        slug: "demo-key",
        name: "Demo",
        description: "demo",
        kind: "opaque",
        egress: { origins: ["https://api.example.com"] },
        ...extra,
      },
    ],
  }) as never

describe("defineSecrets — v2 dispatch", () => {
  it("rejects a value-carrying field in a v2 definition", () => {
    expect(() => defineSecrets(v2({ value: "TEST_CANARY_NOT_A_SECRET" }))).toThrow()
  })
  it("rejects egress smuggled into a v1 definition", () => {
    const v1 = { id: "demo-secrets", secrets: [{ slug: "demo-key", name: "Demo", description: "d", egress: { origins: ["https://api.example.com"] } }] }
    expect(() => defineSecrets(v1 as never)).toThrow(/secrets\/v2/)
  })
  it("accepts a valid v2 definition", () => {
    expect(() => defineSecrets(v2())).not.toThrow()
  })
})
