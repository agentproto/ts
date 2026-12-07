import { describe, expect, it } from "vitest"
import { control, ctx } from "./helpers.js"
import { evaluateControl } from "../controls.js"
import { crc32, decodeStateCode, encodeStateCode, evaluateAssertion, STATE_CODE_SNIPPET, verifyStateCode, type CodePayload } from "../state-code.js"

const payload: CodePayload = { v: 1, c: "demo", b: "tool@1", s: "s1", k: "state", n: "0123456789abcdef", t: 0, d: { total: 42, items: ["a"] } }
const schema = { type: "object", required: ["total"], properties: { total: { type: "number" } } }
const vctx = { courseId: "demo", acceptedSteps: ["s1"], blocks: [{ id: "tool", kind: "state" as const, schema }] }

describe("state code format", () => {
  it("round-trips and ignores display line breaks", () => {
    const code = encodeStateCode(payload)
    expect(code).toMatch(/^CSC1\.[A-Za-z0-9_-]+\.[0-9a-f]{8}$/)
    const wrapped = ` ${code.slice(0, 20)}\n${code.slice(20)} `
    const r = decodeStateCode(wrapped)
    expect(r.ok && r.payload).toEqual(payload)
  })

  it("the standalone snippet produces the same code as the encoder", () => {
    const make = new Function(`${STATE_CODE_SNIPPET}; return courseStateCode`)() as (p: unknown) => string
    expect(make(payload)).toBe(encodeStateCode(payload))
    const accents = { ...payload, d: { name: "Zoé — 日本", z: [1, { b: 2, a: 1 }] } }
    expect(make(accents)).toBe(encodeStateCode(accents))
  })

  it("reports each failure of the fixed order", () => {
    const good = encodeStateCode(payload)
    const [, body, crc] = good.split(".") as [string, string, string]
    const failure = (code: string, c = vctx) => {
      const r = verifyStateCode(code, c)
      return r.ok ? "ok" : r.failure
    }
    expect(failure(good)).toBe("ok")
    expect(failure("x".repeat(5000))).toBe("too_long")
    expect(failure("hello")).toBe("bad_prefix")
    expect(failure(`CSC2.${body}.${crc}`)).toBe("unsupported_version")
    expect(failure(`CSC1.${body}`)).toBe("bad_segments")
    expect(failure(`CSC1.${body}.00000000`)).toBe("bad_crc")
    const notJson = Buffer.from("nope").toString("base64url")
    expect(failure(`CSC1.${notJson}.${crc32(Buffer.from(notJson, "base64url")).toString(16).padStart(8, "0")}`)).toBe("bad_payload")
    expect(failure(encodeStateCode({ ...payload, c: "other" }))).toBe("wrong_course")
    expect(failure(encodeStateCode({ ...payload, s: "s0" }))).toBe("step_not_accepted")
    expect(failure(encodeStateCode({ ...payload, b: "ghost@1" }))).toBe("unknown_block")
    expect(failure(encodeStateCode({ ...payload, d: { total: "x" } }))).toBe("schema_mismatch")
  })
})

describe("assertions", () => {
  const a = (x: object) => evaluateAssertion({ ...x } as never, { n: 5, list: ["a", "b"], s: "hello", obj: {} }, { resolveRef: () => ["a", "z"], priorCode: () => ({ list: ["a"] }) })
  it("covers every operator", () => {
    expect(a({ path: "/n", op: "eq", value: 5 })).toBeNull()
    expect(a({ path: "/n", op: "approx", value: 5.04, tolerance: 0.05 })).toBeNull()
    expect(a({ path: "/n", op: "approx", value: 10, tolerance: 0.4, tolerance_mode: "rel" })).not.toBeNull()
    expect(a({ path: "/list/0", op: "in", ref: { file: "exemple/x.json", pointer: "" } })).toBeNull()
    expect(a({ path: "/list/1", op: "not_in", ref: { file: "exemple/x.json", pointer: "" } })).toBeNull()
    expect(a({ path: "/list", op: "contains", value: "b" })).toBeNull()
    expect(a({ path: "/s", op: "not_contains", value: "xyz" })).toBeNull()
    expect(a({ path: "/n", op: "exists" })).toBeNull()
    expect(a({ path: "/missing", op: "absent" })).toBeNull()
    expect(a({ path: "/n", op: "gte", value: 5 })).toBeNull()
    expect(a({ path: "/n", op: "lte", value: 4 })).not.toBeNull()
    expect(a({ path: "/list", op: "len_eq", value: 2 })).toBeNull()
    expect(a({ path: "/list", op: "len_delta", value: 1, ref: { prior: { step: "s0", code_id: "base", pointer: "/list" } } })).toBeNull()
    expect(a({ path: "/list", op: "len_delta", value: 2, ref: { prior: { step: "s0", code_id: "base", pointer: "/list" } } })).not.toBeNull()
  })
})

describe("state-code control", () => {
  const c = control({
    type: "state-code",
    hints: ["look again"],
    codes: [
      { id: "a", label: "A", assertions: [{ path: "/total", op: "eq", value: 42 }] },
      { id: "b", label: "B", assertions: [] },
    ],
  })
  const make = (over: Partial<CodePayload>) => encodeStateCode({ ...payload, ...over })
  const context = () => ctx({ stepId: "s1", blocks: vctx.blocks })

  it("passes with two different emissions", async () => {
    const input = { codes: { a: make({}), b: make({ n: "fedcba9876543210" }) } }
    expect((await evaluateControl(c, input, context())).verdict).toBe("passed")
  })

  it("an unreadable code is declared with a signal and is not an attempt (T8)", async () => {
    const r = await evaluateControl(c, { codes: { a: "CSC1.garbage.00000000", b: make({}) } }, context())
    expect(r).toMatchObject({ verdict: "declared", reason: "unreadable_code", signal: "unreadable_code", countsAttempt: false })
  })

  it("a readable but wrong state is not_yet with the author's hint and no detail", async () => {
    const r = await evaluateControl(c, { codes: { a: make({ d: { total: 1 } }), b: make({ n: "fedcba9876543210" }) } }, context())
    expect(r).toMatchObject({ verdict: "not_yet", hint: "look again", countsAttempt: true })
    expect(JSON.stringify({ ...r, diagnostics: undefined })).not.toContain("total")
  })

  it("the same emission in two slots is not_yet", async () => {
    const same = make({})
    const r = await evaluateControl(c, { codes: { a: same, b: same } }, context())
    expect(r.verdict).toBe("not_yet")
  })
})
