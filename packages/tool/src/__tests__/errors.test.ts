import { describe, it, expect } from "vitest"
import { isToolError, TOOL_ERROR_BRAND, ToolError, toToolError, toToolResult } from "../errors.js"

describe("ToolError", () => {
  it("carries the structured payload", () => {
    const err = new ToolError({
      code: "rate_limited",
      message: "slow down",
      retryable: true,
    })
    expect(err.code).toBe("rate_limited")
    expect(err.retryable).toBe(true)
    expect(err.message).toBe("slow down")
    expect(err.toJSON()).toEqual({
      code: "rate_limited",
      message: "slow down",
      retryable: true,
    })
  })

  it("defaults retryable to false", () => {
    const err = new ToolError({ code: "internal", message: "oops" })
    expect(err.retryable).toBe(false)
  })
})

describe("toToolError", () => {
  it("passes through ToolError", () => {
    const original = new ToolError({ code: "not_found", message: "no" })
    expect(toToolError(original)).toBe(original)
  })

  it("wraps a plain Error", () => {
    const wrapped = toToolError(new Error("boom"))
    expect(wrapped).toBeInstanceOf(ToolError)
    expect(wrapped.code).toBe("internal")
    expect(wrapped.message).toBe("boom")
  })

  it("wraps non-Error throws", () => {
    const wrapped = toToolError("string-thrown")
    expect(wrapped.code).toBe("internal")
    expect(wrapped.message).toBe("string-thrown")
  })
})

describe("toToolResult", () => {
  it("wraps success value", () => {
    expect(toToolResult({ foo: 1 }, undefined)).toEqual({
      ok: true,
      value: { foo: 1 },
    })
  })

  it("wraps thrown value into error envelope", () => {
    const err = new ToolError({ code: "timeout", message: "30s" })
    const result = toToolResult(undefined, err)
    expect(result).toEqual({
      ok: false,
      error: { code: "timeout", message: "30s", retryable: false },
    })
  })
})

// The daemon bundles its own copy of @agentproto/tool; a tool built with the
// SDK or a harness bundles another. Two copies mean two ToolError classes, so
// a prototype-based `instanceof` fails across them and the daemon would
// re-wrap a tool's structured error as `internal`. This stands in for that
// second copy: a class unrelated to ours, carrying the registry-wide brand.
class ForeignToolError extends Error {
  readonly code: string
  readonly retryable = true
  constructor(code: string, message: string) {
    super(message)
    this.name = "ToolError"
    this.code = code
    Object.defineProperty(this, Symbol.for("agentproto.tool.ToolError"), { value: true })
  }
}

describe("ToolError across module copies", () => {
  it("recognises a ToolError from another copy of the module", () => {
    const foreign = new ForeignToolError("rate_limited", "slow down")
    expect(foreign instanceof ToolError).toBe(true)
    expect(isToolError(foreign)).toBe(true)
  })

  it("toToolError keeps a foreign ToolError as-is instead of re-wrapping it as internal", () => {
    const foreign = new ForeignToolError("not_found", "no such file")
    expect(toToolError(foreign)).toBe(foreign)
    expect(toToolResult(undefined, foreign)).toMatchObject({
      ok: false,
      error: { code: "not_found", message: "no such file" },
    })
  })

  it("recognises an unbranded ToolError from an older copy by its shape", () => {
    const old = Object.assign(new Error("gone"), { name: "ToolError", code: "upstream_error" })
    expect(isToolError(old)).toBe(true)
  })

  it("rejects plain errors and look-alikes without a string code", () => {
    expect(new Error("x") instanceof ToolError).toBe(false)
    expect(isToolError(Object.assign(new Error("x"), { name: "ToolError" }))).toBe(false)
    expect(isToolError({ name: "ToolError", code: "internal", message: "x" })).toBe(false)
  })

  it("brands its own instances; subclasses keep the prototype check", () => {
    class Sub extends ToolError {}
    const own = new ToolError({ code: "timeout", message: "t" })
    expect((own as unknown as Record<symbol, unknown>)[TOOL_ERROR_BRAND]).toBe(true)
    expect(new Sub({ code: "timeout", message: "t" }) instanceof Sub).toBe(true)
    expect(own instanceof Sub).toBe(false)
  })
})
