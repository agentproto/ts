import { describe, expect, it } from "vitest"
import { flattenLeafTypeUnions } from "../mcp/tool-schema.js"

describe("flattenLeafTypeUnions", () => {
  it("flattens a string|string[] property union into a type array", () => {
    // The agentpush `messaging_draft` `to`/`cc`/`bcc` shape that Antigravity's
    // `agy` dropped, making the tool visible but not callable.
    const out = flattenLeafTypeUnions({
      type: "object",
      properties: {
        to: {
          anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description: "Recipient(s)",
        },
      },
    }) as Record<string, any>
    const to = out.properties.to
    expect(to.anyOf).toBeUndefined()
    expect(to.type).toEqual(["string", "array"])
    expect(to.items).toEqual({ type: "string" })
    expect(to.description).toBe("Recipient(s)")
  })

  it("collapses a one-branch union to its type", () => {
    const out = flattenLeafTypeUnions({ anyOf: [{ type: "boolean" }] }) as Record<string, any>
    expect(out.anyOf).toBeUndefined()
    expect(out.type).toBe("boolean")
  })

  it("leaves an enum-style anyOf (const/title) untouched", () => {
    const schema = {
      type: "array",
      items: { anyOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }] },
    }
    expect(flattenLeafTypeUnions(schema)).toEqual(schema)
  })

  it("leaves a union with a $ref untouched", () => {
    const schema = { anyOf: [{ type: "string" }, { $ref: "#/$defs/x" }] }
    expect(flattenLeafTypeUnions(schema)).toEqual(schema)
  })

  it("flattens nested unions inside items and properties", () => {
    const out = flattenLeafTypeUnions({
      type: "array",
      items: {
        type: "object",
        properties: {
          n: { oneOf: [{ type: "integer" }, { type: "number" }] },
        },
      },
    }) as Record<string, any>
    expect(out.items.properties.n.type).toEqual(["integer", "number"])
  })

  it("passes a non-object through", () => {
    expect(flattenLeafTypeUnions("nope")).toBe("nope")
  })
})
