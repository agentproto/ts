/**
 * Direct tests for the HTTP spawn-route helpers in `http-spawn-args.ts` and
 * the JSON guards in `http-json-guards.ts` (the parts not reachable through
 * `buildSpawnSessionHttpArgs` alone).
 */

import { describe, expect, it } from "vitest"
import { isJsonRecord, isStringRecord } from "../http-json-guards.js"
import {
  httpHarnessOf,
  invalidSpawnHttpField,
  parseSkillsField,
  spawnFailureStatus,
  withHttpCaller,
} from "../http-spawn-args.js"

describe("httpHarnessOf", () => {
  it("prefers harness, then adapter, then the preset's harness/adapter", () => {
    expect(httpHarnessOf({ harness: "h", adapter: "a" }, { harness: "ph" })).toBe("h")
    expect(httpHarnessOf({ harness: "", adapter: "a" }, { harness: "ph" })).toBe("a")
    expect(httpHarnessOf({}, { harness: "ph", adapter: "pa" })).toBe("ph")
    expect(httpHarnessOf({}, { adapter: "pa" })).toBe("pa")
    expect(httpHarnessOf({ harness: 3 }, undefined)).toBeUndefined()
  })
})

describe("withHttpCaller", () => {
  it("overwrites a body-set callerSessionId only when the trusted one is present", () => {
    const body = { a: 1, callerSessionId: "from-body" }
    expect(withHttpCaller(body, "trusted")).toEqual({ a: 1, callerSessionId: "trusted" })
    expect(withHttpCaller(body, undefined)).toBe(body)
  })
})

describe("spawnFailureStatus", () => {
  it.each([
    ["adapter_not_found", 404],
    ["no_cwd", 404],
    ["orchestrator_not_enabled", 501],
    ["orchestrator_max_depth_exceeded", 409],
    ["already_continued", 409],
    ["delegation_denied", 403],
    ["sandbox_preflight_failed", 502],
    ["sandbox_placement_exhausted", 502],
    ["sandbox_egress_all_cooling", 503],
    ["auth_profile_denied", 403],
    ["stdio_mount_denied", 403],
    ["identity_mismatch", 403],
    ["invalid_agent", 400],
    ["mcp_transport_unsupported", 400],
    ["unknown_bundle", 400],
    ["placement_invalid", 400],
    ["operator_unresolvable", 400],
    ["resume_conversation_unavailable", 400],
    ["resume_cwd_missing", 400],
    ["something_else", 500],
  ])("%s → %i", (code, status) => {
    expect(spawnFailureStatus(code)).toBe(status)
  })
})

describe("invalidSpawnHttpField", () => {
  it("accepts a body without the guarded fields", () => {
    expect(invalidSpawnHttpField({ prompt: "hi" })).toBeUndefined()
    expect(invalidSpawnHttpField({ commandSandbox: "strict" })).toBeUndefined()
  })

  it("rejects an unknown commandSandbox mode", () => {
    expect(invalidSpawnHttpField({ commandSandbox: "loose" })).toEqual({
      error: "invalid_command_sandbox",
      message: 'commandSandbox must be one of "off", "workspace", "strict" (got "loose").',
    })
  })

  it("rejects a malformed placement and placement + sandbox together", () => {
    expect(invalidSpawnHttpField({ placement: { nope: 1 } })?.error).toBe("placement_invalid")
    const valid = { ladder: [{ sandbox: "e2b" }] }
    expect(invalidSpawnHttpField({ placement: valid })).toBeUndefined()
    expect(invalidSpawnHttpField({ placement: valid, sandbox: "e2b" })).toEqual({
      error: "placement_invalid",
      message: "placement and sandbox are mutually exclusive; put the sandbox on a ladder rung.",
    })
    expect(invalidSpawnHttpField({ placement: valid, sandbox: "" })).toBeUndefined()
  })

  it("rejects a modelPolicy with an unknown key", () => {
    expect(invalidSpawnHttpField({ modelPolicy: { allow: ["a"], extra: 1 } })?.error).toBe(
      "invalid_model_policy",
    )
    expect(invalidSpawnHttpField({ modelPolicy: null })).toBeUndefined()
  })
})

describe("parseSkillsField", () => {
  it("accepts a string array or its JSON string, nothing else", () => {
    expect(parseSkillsField(["a", "b"])).toEqual(["a", "b"])
    expect(parseSkillsField('["c"]')).toEqual(["c"])
    expect(parseSkillsField(["a", 1])).toBeUndefined()
    expect(parseSkillsField("c")).toBeUndefined()
  })
})

describe("http-json-guards", () => {
  it("isJsonRecord accepts plain objects only", () => {
    expect(isJsonRecord({})).toBe(true)
    expect(isJsonRecord([])).toBe(false)
    expect(isJsonRecord(null)).toBe(false)
    expect(isJsonRecord("x")).toBe(false)
  })

  it("isStringRecord requires every value to be a string", () => {
    expect(isStringRecord({ a: "b" })).toBe(true)
    expect(isStringRecord({ a: 1 })).toBe(false)
    expect(isStringRecord(["a"])).toBe(false)
  })
})
