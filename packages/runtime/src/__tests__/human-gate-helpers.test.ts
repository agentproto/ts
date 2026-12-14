/**
 * Direct tests for the pure helpers of mcp-modern/human-gate.ts: client
 * capability detection, secret-field and secret-query guards, the flat form
 * schema validator, approval URL building, form content coercion, elicit
 * result parsing, and the subtree / self-approval boundary.
 */
import { describe, expect, it } from "vitest"

import {
  buildApprovalUrl,
  canCallerResolvePermission,
  checkApprovalUrl,
  clientSupportsElicitation,
  coerceFormContent,
  isSecretField,
  isSecretQueryKey,
  isSessionInSubtreeScope,
  parseElicitResult,
  validateFlatFormSchema,
  type ElicitRequestedSchema,
} from "../mcp-modern/human-gate.js"
import type { PendingPermission, SessionsRegistry } from "../sessions/sessions.js"

describe("clientSupportsElicitation", () => {
  it("is false without capabilities or a non-object elicitation", () => {
    expect(clientSupportsElicitation(undefined, "form")).toBe(false)
    expect(clientSupportsElicitation({}, "form")).toBe(false)
    expect(clientSupportsElicitation({ elicitation: true }, "form")).toBe(false)
  })
  it("treats an empty elicitation object as form-only", () => {
    expect(clientSupportsElicitation({ elicitation: {} }, "form")).toBe(true)
    expect(clientSupportsElicitation({ elicitation: {} }, "url")).toBe(false)
  })
  it("reads the declared modes", () => {
    expect(clientSupportsElicitation({ elicitation: { url: {} } }, "url")).toBe(true)
    expect(clientSupportsElicitation({ elicitation: { url: {} } }, "form")).toBe(false)
    expect(clientSupportsElicitation({ elicitation: { form: {}, url: {} } }, "form")).toBe(true)
  })
})

describe("isSecretField", () => {
  it("flags secret-looking keys", () => {
    for (const key of ["password", "api_key", "apiKey", "api-key", "access_token", "client_secret", "cvv", "passwords"]) {
      expect(isSecretField(key)).toBe(true)
    }
  })
  it("flags a secret ask in the description", () => {
    expect(isSecretField("value", "Paste your API key")).toBe(true)
    expect(isSecretField("value", "Your credit card number")).toBe(true)
  })
  it("lets ordinary fields through", () => {
    for (const key of ["name", "email", "keyboard", "username", "comment"]) {
      expect(isSecretField(key)).toBe(false)
    }
    expect(isSecretField("value", "Pick a colour")).toBe(false)
  })
})

describe("isSecretQueryKey", () => {
  it("flags credential-like keys, including camelCase and prefixes", () => {
    for (const key of ["token", "accessToken", "APIKey", "sessionid", "sig", "auth_code", "password"]) {
      expect(isSecretQueryKey(key)).toBe(true)
    }
  })
  it("lets ordinary keys through", () => {
    for (const key of ["designer", "insight", "tab", "page", "approval"]) {
      expect(isSecretQueryKey(key)).toBe(false)
    }
  })
})

describe("checkApprovalUrl / buildApprovalUrl", () => {
  it("names each refusal", () => {
    expect(checkApprovalUrl(undefined, "a1")).toEqual({ ok: false, reason: "missing_base" })
    expect(checkApprovalUrl("", "a1")).toEqual({ ok: false, reason: "missing_base" })
    expect(checkApprovalUrl("not a url", "a1")).toEqual({ ok: false, reason: "invalid_url" })
    expect(checkApprovalUrl("ftp://console.example/", "a1")).toEqual({ ok: false, reason: "unsupported_scheme" })
    expect(checkApprovalUrl("https://u:p@console.example/", "a1")).toEqual({ ok: false, reason: "credential_in_url" })
    expect(checkApprovalUrl("https://console.example/#frag", "a1")).toEqual({ ok: false, reason: "credential_in_url" })
    expect(checkApprovalUrl("https://console.example/?token=x", "a1")).toEqual({ ok: false, reason: "secret_query_key" })
  })
  it("appends the approval id to an accepted base", () => {
    expect(checkApprovalUrl("https://console.example/app?tab=1", "ap_1")).toEqual({
      ok: true,
      url: "https://console.example/app?tab=1&approval=ap_1",
    })
    expect(buildApprovalUrl("http://localhost:3000/", "ap_2")).toBe("http://localhost:3000/?approval=ap_2")
    expect(buildApprovalUrl("https://console.example/?secret=1", "ap_3")).toBeUndefined()
  })
})

describe("validateFlatFormSchema", () => {
  const ok = (properties: Record<string, unknown>) => validateFlatFormSchema({ type: "object", properties })

  it("accepts a flat schema", () => {
    const schema = {
      type: "object",
      properties: {
        name: { type: "string", format: "email" },
        count: { type: "integer" },
        agree: { type: "boolean" },
        color: { type: "string", enum: ["red", "blue"] },
        size: { oneOf: [{ const: "s", title: "Small" }] },
        tags: { type: "array", items: { type: "string", enum: ["a", "b"] } },
      },
      required: ["name"],
    }
    const result = validateFlatFormSchema(schema)
    expect(result.ok).toBe(true)
  })

  it("rejects non-objects and wrong top-level shapes", () => {
    expect(validateFlatFormSchema(null)).toEqual({ ok: false, reason: "requestedSchema must be an object" })
    expect(validateFlatFormSchema({ type: "array" })).toEqual({ ok: false, reason: "requestedSchema.type must be 'object'" })
    expect(validateFlatFormSchema({ type: "object", anyOf: [], properties: { a: { type: "string" } } })).toEqual({
      ok: false,
      reason: "top-level $ref/combinators are not allowed in requestedSchema",
    })
    expect(validateFlatFormSchema({ type: "object" })).toEqual({ ok: false, reason: "requestedSchema.properties must be an object" })
    expect(ok({})).toEqual({ ok: false, reason: "requestedSchema.properties must not be empty" })
  })

  it("rejects nested, secret and unsupported properties", () => {
    expect(ok({ a: { type: "object" } })).toEqual({ ok: false, reason: "property 'a' cannot have type 'object' (must be flat)" })
    expect(ok({ a: { properties: {} } })).toEqual({
      ok: false,
      reason: "property 'a' must be flat (no nested objects, $ref, or allOf)",
    })
    expect(ok({ password: { type: "string" } })).toEqual({
      ok: false,
      reason: "property 'password' carries secret/sensitive data and is forbidden in form mode",
    })
    expect(ok({ a: { type: "string", format: "phone" } })).toEqual({ ok: false, reason: "property 'a' has unsupported string format" })
    expect(ok({ a: { type: "array", items: { type: "number" } } })).toEqual({
      ok: false,
      reason: "array property 'a' only allows string enum or anyOf const/title items",
    })
    expect(ok({ a: { type: "array" } })).toEqual({ ok: false, reason: "array property 'a' must declare enum items" })
    expect(ok({ a: { type: "null" } })).toEqual({ ok: false, reason: "property 'a' has unsupported type 'null'" })
  })
})

describe("coerceFormContent", () => {
  const schema: ElicitRequestedSchema = {
    type: "object",
    properties: {
      name: { type: "string" },
      n: { type: "integer" },
      ok: { type: "boolean" },
      color: { type: "string", enum: ["red", "blue"] },
      tags: { type: "array", items: { type: "string", enum: ["a", "b"] } },
    },
    required: ["name"],
  }

  it("keeps only declared, well-typed values", () => {
    expect(coerceFormContent(schema, { name: "x", n: 3, ok: true, color: "red", tags: ["a"], extra: 1 })).toEqual({
      ok: true,
      value: { name: "x", n: 3, ok: true, color: "red", tags: ["a"] },
    })
  })

  it("skips absent optional fields", () => {
    expect(coerceFormContent(schema, { name: "x" })).toEqual({ ok: true, value: { name: "x" } })
  })

  it("reports missing required and wrongly typed fields", () => {
    expect(coerceFormContent(schema, { name: "" })).toEqual({ ok: false, missing: ["name"] })
    expect(coerceFormContent(schema, { name: "x", n: 1.5, color: "green", tags: ["z"] })).toEqual({
      ok: false,
      missing: ["n", "color", "tags"],
    })
  })
})

describe("parseElicitResult", () => {
  it("parses the three actions", () => {
    expect(parseElicitResult({ action: "decline" })).toEqual({ action: "decline" })
    expect(parseElicitResult({ action: "cancel" })).toEqual({ action: "cancel" })
    expect(parseElicitResult({ action: "accept" })).toEqual({ action: "accept" })
    expect(parseElicitResult({ action: "accept", content: { a: 1 } })).toEqual({ action: "accept", content: { a: 1 } })
  })
  it("returns null on malformed input", () => {
    expect(parseElicitResult(null)).toBeNull()
    expect(parseElicitResult({ action: "other" })).toBeNull()
    expect(parseElicitResult({ action: "accept", content: "x" })).toBeNull()
  })
})

describe("subtree scope and self-approval boundary", () => {
  // root ← child ← grandchild ; other is unrelated
  const parents: Record<string, string | undefined> = { root: undefined, child: "root", grandchild: "child", other: undefined }
  const registry = {
    get: (id: string) => (id in parents ? { parentSessionId: parents[id] } : undefined),
  } as unknown as Pick<SessionsRegistry, "get">

  it("lets the operator see everything", () => {
    expect(isSessionInSubtreeScope(registry, undefined, "other")).toBe(true)
  })
  it("scopes a session to itself and its descendants", () => {
    expect(isSessionInSubtreeScope(registry, "root", "root")).toBe(true)
    expect(isSessionInSubtreeScope(registry, "root", "grandchild")).toBe(true)
    expect(isSessionInSubtreeScope(registry, "child", "root")).toBe(false)
    expect(isSessionInSubtreeScope(registry, "root", "other")).toBe(false)
    expect(isSessionInSubtreeScope(registry, "root", "unknown")).toBe(false)
  })
  it("never lets a session resolve its own permission", () => {
    const pending = (sessionId: string) => ({ sessionId }) as unknown as PendingPermission
    expect(canCallerResolvePermission(registry, undefined, pending("root"))).toBe(true)
    expect(canCallerResolvePermission(registry, "child", pending("child"))).toBe(false)
    expect(canCallerResolvePermission(registry, "root", pending("grandchild"))).toBe(true)
    expect(canCallerResolvePermission(registry, "child", pending("other"))).toBe(false)
  })
})
