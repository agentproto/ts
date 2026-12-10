import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { parseSecretsManifest } from "../../manifest/index.js"
import {
  envBindings,
  envDeliveryFor,
  isBlindOnly,
  parseSecretsV2Manifest,
  SecretsV2Error,
  validateSecretsV2,
} from "../index.js"

const here = dirname(fileURLToPath(import.meta.url))
const example = readFileSync(join(here, "fixtures", "SECRETS.v2.md"), "utf8")
const PROFILES = ["anthropic", "openai", "github", "qonto", "fireworks", "stripe", "aws", "ovh"]

const base = () => ({
  schema: "secrets/v2" as const,
  secrets: [
    {
      slug: "demo-key",
      name: "Demo",
      description: "demo",
      kind: "opaque" as const,
      egress: { origins: ["https://api.example.com"], locations: [{ in: "header" as const, name: "authorization", scheme: "bearer" as const }] },
    },
  ],
})
const mut = (f: (c: any) => void) => {
  const c = structuredClone(base())
  f(c)
  return c
}
const rejects = (c: unknown, re?: RegExp) => {
  expect(() => validateSecretsV2(c)).toThrow(SecretsV2Error)
  if (re) expect(() => validateSecretsV2(c)).toThrow(re)
}

describe("secrets/v2 — positives", () => {
  it("accepts the generated example covering the 8 real profiles", () => {
    const m = parseSecretsV2Manifest(example)
    expect(m.frontmatter.secrets.map((s) => s.egress?.profile).sort()).toEqual([...PROFILES].sort())
    expect(m.frontmatter.egressPolicy?.unknownHosts).toBe("closed")
  })
  it.each(PROFILES)("profile %s is accepted by parseSecretsManifest (v2 dispatch)", (p) => {
    const m = parseSecretsManifest(example)
    expect(m.frontmatter.secrets.some((s: any) => s.egress?.profile === p)).toBe(true)
  })
  it("sign profiles are composite with parts", () => {
    const m = parseSecretsV2Manifest(example)
    for (const s of m.frontmatter.secrets.filter((x) => x.egress?.sign)) {
      expect(s.kind).toBe("composite")
      expect(s.egress!.parts!.length).toBeGreaterThanOrEqual(2)
    }
  })
  it("accepts a bounded wildcard origin", () => {
    expect(() => validateSecretsV2(mut((c) => (c.secrets[0].egress.origins = ["https://*.amazonaws.com"])))).not.toThrow()
  })
})

describe("secrets/v2 — negatives", () => {
  it.each(["value", "plaintext", "ciphertext", "secret", "data", "key", "token"])("forbids '%s' on an entry", (f) => {
    rejects(mut((c) => (c.secrets[0][f] = "TEST_CANARY_SECRET_x")), /forbidden/)
  })
  it("forbids a value field nested deep (metadata, egress)", () => {
    rejects(mut((c) => (c.secrets[0].metadata = { a: { b: [{ token: "x" }] } })), /forbidden/)
    rejects(mut((c) => (c.secrets[0].egress.fake = { value: "x" })))
  })
  it.each([
    ["https://api.*.com"],
    ["https://*.com"],
    ["https://example.com/v1"],
    ["ftp://example.com"],
    ["https://*example.com"],
  ])("rejects origin %s", (o) => rejects(mut((c) => (c.secrets[0].egress.origins = [o]))))
  it("rejects empty origins, unknown method, maxOccurrences 2, unknown egress field", () => {
    rejects(mut((c) => (c.secrets[0].egress.origins = [])))
    rejects(mut((c) => (c.secrets[0].egress.methods = ["TRACE"])))
    rejects(mut((c) => (c.secrets[0].egress.maxOccurrences = 2)))
    rejects(mut((c) => (c.secrets[0].egress.extra = 1)))
  })
  it("rejects bad location (query, unknown scheme)", () => {
    rejects(mut((c) => (c.secrets[0].egress.locations = [{ in: "query", name: "k", scheme: "raw" }])))
    rejects(mut((c) => (c.secrets[0].egress.locations = [{ in: "header", name: "x", scheme: "digest" }])))
  })
  it("enforces sign/mode/parts cross rules", () => {
    rejects(mut((c) => (c.secrets[0].egress.mode = "sign")), /requires 'sign'/)
    rejects(mut((c) => (c.secrets[0].egress.sign = "aws-sigv4")))
    rejects(mut((c) => (c.secrets[0].egress.mode = "inject", c.secrets[0].egress.sign = "ovh-1")))
  })
  it("enforces composite <-> parts", () => {
    rejects(mut((c) => (c.secrets[0].kind = "composite")), /composite/)
    rejects(mut((c) => (c.secrets[0].egress.parts = [{ name: "a" }, { name: "b" }])), /composite/)
    rejects(mut((c) => { c.secrets[0].kind = "composite"; c.secrets[0].egress.parts = [{ name: "a" }] }))
    rejects(mut((c) => { c.secrets[0].kind = "composite"; c.secrets[0].egress.parts = [{ name: "a" }, { name: "a" }] }), /duplicate/)
  })
  it("rejects bad egressPolicy and duplicate slugs and wrong schema id", () => {
    rejects(mut((c) => (c.egressPolicy = { unknownHosts: "maybe" })))
    rejects(mut((c) => (c.egressPolicy = { sessionTtl: "forever" })))
    rejects(mut((c) => c.secrets.push(structuredClone(c.secrets[0]))), /duplicate slug/)
    rejects(mut((c) => (c.schema = "secrets/v3")))
  })
  it("parseSecretsV2Manifest refuses a file without the v2 declaration", () => {
    expect(() => parseSecretsV2Manifest("---\nsecrets:\n  - {slug: abc, name: A, description: d}\n---\n")).toThrow(/secrets\/v2/)
  })
})

describe("v1 compatibility", () => {
  const v1 = "---\nsecrets:\n  - slug: legacy-key\n    name: Legacy\n    description: old\n    kind: opaque\n    metadata:\n      bindings: {env: LEGACY_KEY}\n      data: allowed-in-v1-metadata\n---\nbody\n"
  it("a v1 file parses exactly as before", () => {
    const m = parseSecretsManifest(v1)
    expect((m.frontmatter.secrets[0] as { slug: string }).slug).toBe("legacy-key")
  })
  it("v1 rejects unknown top-level keys as before", () => {
    expect(() => parseSecretsManifest("---\nfoo: 1\nsecrets:\n  - {slug: abc, name: A, description: d}\n---\n")).toThrow()
  })
  it("v1 cannot smuggle egress / composite / egressPolicy without the v2 declaration", () => {
    const e = "---\nsecrets:\n  - slug: abc\n    name: A\n    description: d\n    egress: {origins: ['https://api.example.com']}\n---\n"
    expect(() => parseSecretsManifest(e)).toThrow(/secrets\/v2/)
    expect(() => parseSecretsManifest("---\negressPolicy: {unknownHosts: open}\nsecrets:\n  - {slug: abc, name: A, description: d}\n---\n")).toThrow(/secrets\/v2/)
    expect(() => parseSecretsManifest("---\nsecrets:\n  - {slug: abc, name: A, description: d, kind: composite}\n---\n")).toThrow(/secrets\/v2/)
  })
})

describe("blind-only: never an env fallback", () => {
  it("egress without bindings.env is blind-only and has no env delivery", () => {
    const e = base().secrets[0]!
    expect(isBlindOnly(e)).toBe(true)
    expect(envDeliveryFor(e)).toBeNull()
    expect(envBindings(e as { metadata?: Record<string, unknown> })).toEqual([])
  })
  it("fake.env is a fake-token variable, NOT a reveal binding", () => {
    const e = { ...base().secrets[0]!, egress: { ...base().secrets[0]!.egress, fake: { env: "DEMO_API_KEY" } } }
    expect(envDeliveryFor(e)).toBeNull()
  })
  it("an explicit bindings.env keeps the v1 meaning", () => {
    const e = { ...base().secrets[0]!, metadata: { bindings: { env: "DEMO_KEY" } } }
    expect(isBlindOnly(e)).toBe(false)
    expect(envDeliveryFor(e)).toEqual(["DEMO_KEY"])
  })
  it("every secret of the 8-profile example is blind-only", () => {
    for (const s of parseSecretsV2Manifest(example).frontmatter.secrets) {
      expect(isBlindOnly(s)).toBe(true)
      expect(envDeliveryFor(s)).toBeNull()
    }
  })
})

describe("secrets/v2 — review follow-ups", () => {
  it("allowHosts wildcard needs >= 2 labels (never a whole TLD)", () => {
    const ok = (h: string) => validateSecretsV2({ ...base(), egressPolicy: { allowHosts: [h] } })
    expect(() => ok("*.example.com")).not.toThrow()
    expect(() => ok("api.example.com:8443")).not.toThrow()
    expect(() => ok("*.com")).toThrow(SecretsV2Error)
    expect(() => ok("*.io")).toThrow(SecretsV2Error)
  })
  it("validateSecretsV2 requires the schema: secrets/v2 declaration", () => {
    const { schema: _s, ...undeclared } = base()
    expect(() => validateSecretsV2(undeclared)).toThrow(/secrets\/v2/)
  })
  it("composite is an accepted kind in the authored TS type", () => {
    const e: import("../../types.js").SecretEntry = { slug: "aws-demo", name: "x", description: "x", kind: "composite" }
    expect(e.kind).toBe("composite")
  })
})
