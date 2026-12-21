/**
 * The canonical rules for "where did this session run". This is the ONE suite
 * that pins them: the usage rollup's `type` dimension and the Langfuse
 * tracer's `sessionOriginType` both route through this classifier, and their
 * own suites only assert that they do (no second copy of these rules).
 */

import { describe, expect, it } from "vitest"

import { deriveSessionType } from "../sessions/session-type.js"

describe("deriveSessionType", () => {
  it("classifies a ci: origin as ci", () => {
    expect(deriveSessionType({ origin: "ci:github" })).toBe("ci")
    expect(deriveSessionType({ origin: "ci:pr-review" })).toBe("ci")
  })

  it("trims and lowercases the origin before matching", () => {
    expect(deriveSessionType({ origin: "CI:github" })).toBe("ci")
    expect(deriveSessionType({ origin: "  ci:github  " })).toBe("ci")
    expect(deriveSessionType({ origin: "Sandbox:OVH" })).toBe("sandbox")
    expect(deriveSessionType({ origin: "\tsandbox:e2b\n" })).toBe("sandbox")
  })

  it("classifies a sandbox: origin as sandbox", () => {
    expect(deriveSessionType({ origin: "sandbox:ovh" })).toBe("sandbox")
    expect(deriveSessionType({ origin: "sandbox:e2b" })).toBe("sandbox")
  })

  it("classifies a non-empty sandboxId as sandbox", () => {
    expect(deriveSessionType({ sandboxId: "sbx_123" })).toBe("sandbox")
  })

  it("treats an empty or blank sandboxId as absent", () => {
    expect(deriveSessionType({ sandboxId: "" })).toBe("local")
    expect(deriveSessionType({ sandboxId: "   " })).toBe("local")
  })

  it("classifies a non-null sandboxDeliveryTarget as sandbox", () => {
    expect(deriveSessionType({ sandboxDeliveryTarget: { branch: "work" } })).toBe("sandbox")
    expect(deriveSessionType({ sandboxDeliveryTarget: "pr-7" })).toBe("sandbox")
  })

  it("classifies a null sandbox field as local, not sandbox", () => {
    expect(deriveSessionType({ sandboxDeliveryTarget: null })).toBe("local")
    expect(deriveSessionType({ sandboxId: null as never })).toBe("local")
    expect(deriveSessionType({ sandboxDelivery: null })).toBe("local")
  })

  it("classifies any other non-null sandbox* field as sandbox", () => {
    expect(deriveSessionType({ sandboxConfig: { image: "base" } })).toBe("sandbox")
    expect(deriveSessionType({ sandboxRepoRoot: "/work/repo" })).toBe("sandbox")
    expect(deriveSessionType({ sandboxTeardown: true })).toBe("sandbox")
    expect(deriveSessionType({ sandboxDelivery: { branch: "work" } })).toBe("sandbox")
  })

  it("does not read non-sandbox fields as coordinates", () => {
    expect(deriveSessionType({ origin: "whatsapp:thread" })).toBe("local")
    expect(deriveSessionType({ sandbox: undefined })).toBe("local")
    expect(deriveSessionType({})).toBe("local")
    expect(deriveSessionType({ origin: undefined, sandboxId: undefined })).toBe("local")
  })

  it("only matches the ci: / sandbox: prefixes, not bare words", () => {
    expect(deriveSessionType({ origin: "sandboxed" })).toBe("local")
    expect(deriveSessionType({ origin: "ci" })).toBe("local")
    expect(deriveSessionType({ origin: 42 as never })).toBe("local")
  })

  it("prefers ci: over sandbox coordinates when both are present", () => {
    expect(deriveSessionType({ origin: "ci:github", sandboxId: "sbx_1" })).toBe("ci")
    expect(deriveSessionType({ origin: "ci:github", sandboxConfig: { image: "base" } })).toBe("ci")
  })
})
