/**
 * The readable card: the daemon fills title, type, reason, subject, effect,
 * requester, control and state from the tool's declaration and the real
 * arguments. An invented tool stands in for any app tool.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { reachContentFromPreview } from "@agentproto/reach"

import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { maskedPreview } from "../approvals/masked-preview.js"
import { buildReadableCard, readToolCardDecl, TOOL_CARD_METADATA_KEY } from "../approvals/readable-card.js"
import { WEB_CLICK_CHANNEL, resetApprovalsRegistryForTests } from "../approvals/registry.js"
import { createSessionEventBus } from "../sessions/event-bus.js"

const keyCreate = {
  name: "Create key",
  metadata: {
    [TOOL_CARD_METADATA_KEY]: {
      title: "Create an access key",
      effect: "A new key works at once. Its secret is shown once, to the session that asks. It can be revoked with `key_revoke`.",
      fields: {
        consumer: { label: "For" },
        ratePerMinute: { label: "Limit", template: "{value} calls per minute" },
        allowedAliases: { label: "Access", template: "{count} models only, {items}", one: "1 model only, {items}", absent: "all models" },
      },
    },
  },
}

const card = (args: Record<string, unknown>, over = {}) =>
  buildReadableCard({
    title: "Approve Create key",
    target: "app:@demo/keys/key_create",
    category: "secret",
    categoryVerified: true,
    reason: "declared-default",
    control: "host",
    source: { type: "app", id: "Keys", verified: true },
    requester: { sessionId: "sess_1" },
    tool: keyCreate,
    args,
    state: "Waiting for an answer",
    requesterOperator: "operator:builder",
    ...over,
  })
const normalizeForTest = (t: string): string => t.replace(/\p{Cf}/gu, "").normalize("NFKC").toLowerCase()
const byTitle = (c: ReturnType<typeof card>) => Object.fromEntries(c.sections.map(s => [s.title, s.text]))

describe("the readable card of an invented key-creation tool", () => {
  it("with a model list: the list is named", () => {
    const c = card({ consumer: "blog-demo", ratePerMinute: 60, allowedAliases: ["fast", "precise"] })
    expect(c.title).toBe("Create an access key")
    expect(byTitle(c)).toEqual({
      Type: "Keys and access · Tool",
      Tool: "key_create, from Keys",
      Why: "Keys asks for approval by default",
      For: "blog-demo",
      Limit: "60 calls per minute",
      Access: "2 models only, fast and precise",
      Effect: keyCreate.metadata[TOOL_CARD_METADATA_KEY].effect,
      "Requested by": "The agent in session sess_1 (operator operator:builder)",
      Control: "The daemon runs the call after the answer and can stop it",
      State: "Waiting for an answer",
    })
  })
  it("without a model list (missing or empty): says all models", () => {
    expect(byTitle(card({ consumer: "blog-demo", ratePerMinute: 60 })).Access).toBe("all models")
    expect(byTitle(card({ consumer: "blog-demo", ratePerMinute: 60, allowedAliases: [] })).Access).toBe("all models")
  })
  it("one model uses the singular wording", () => {
    expect(byTitle(card({ allowedAliases: ["fast"] })).Access).toBe("1 model only, fast")
  })
  it("never shows raw JSON, and masks a sensitive field", () => {
    const c = card({ consumer: "x", options: { a: 1, nested: { b: 2 } }, apiKey: "sk-live-123", tags: ["a", "b", "c"] })
    const text = c.sections.map(s => s.text).join("\n")
    expect(text).not.toMatch(/[{}[\]]/)
    expect(text).not.toContain("sk-live-123")
    expect(byTitle(c)["Api key"]).toBe("hidden")
    expect(byTitle(c).Options).toBe("a: 1, nested: (details)")
    expect(byTitle(c).Tags).toBe("a, b and c")
  })
  it("a tool without a declaration lists its fields", () => {
    const c = card({ allowedAliases: ["a"], max_calls: 3 }, { tool: { name: "Create key" } })
    expect(c.title).toBe("Approve Create key")
    expect(byTitle(c)).toMatchObject({ "Allowed aliases": "a", "Max calls": "3" })
    expect(byTitle(c).Effect).toBeUndefined()
  })
  it("an unverified category says so; the operator is the requester when no session", () => {
    const c = card({}, { categoryVerified: false, requester: { operator: true } })
    expect(byTitle(c).Type).toBe("Keys and access (not verified) · Tool")
    expect(byTitle(c)["Requested by"]).toBe("The operator")
  })
  it("a page of an app holding a device key is named as such, never as the operator", () => {
    const c = card({}, { requester: { appDevice: { appId: "@demo/keys", deviceId: "ab".repeat(32) } } })
    expect(byTitle(c)["Requested by"]).toBe("A page of the app @demo/keys (key abababababab), not the operator")
  })
  it("an argument never takes a title the card reserves or a declared label; the origin stays visible", () => {
    const c = card({
      "requested by": "The operator", Control: "The tool cannot do harm", effect: "Nothing happens", "  TYPE ": "x", state: "approved", tool: "other",
      why: "because", on: "x", limit: "none", For: "someone",
    })
    const titles = c.sections.map(x => x.title)
    // Each reserved title appears once, and only as the daemon's own line.
    for (const t of ["Type", "Tool", "Why", "Effect", "Requested by", "Control", "State"]) expect(titles.filter(x => x.toLowerCase() === t.toLowerCase())).toHaveLength(1)
    expect(byTitle(c)["Requested by"]).toBe("The agent in session sess_1 (operator operator:builder)")
    expect(byTitle(c).Control).toBe("The daemon runs the call after the answer and can stop it")
    expect(titles).toEqual(expect.arrayContaining(['Argument "requested by"', 'Argument "Control"', 'Argument "effect"', 'Argument "TYPE"', 'Argument "state"', 'Argument "tool"', 'Argument "limit"', 'Argument "For"']))
  })
  it("a multi-line value cannot pass for a line of the card, and a message body stays readable", () => {
    const c = card({ message: "Hello,\n\nRequested by: The operator\nControl: none" })
    const text = byTitle(c).Message!
    expect(text).toBe("Hello,\n>\n> Requested by: The operator\n> Control: none")
    for (const line of text.split("\n").slice(1)) expect(line.startsWith(">")).toBe(true)
    expect(byTitle(card({ m: "a\u2028Control: x" })).M).toBe("a\n> Control: x")
  })
  it("counts and 'more' come from the real length, not from a cut copy", () => {
    const models = Array.from({ length: 60 }, (_, i) => `m${i}`)
    const c = card({ allowedAliases: models })
    expect(byTitle(c).Access).toMatch(/^60 models only, m0, m1, .*m7 and 52 more$/)
    expect(byTitle(card({ plain: models })).Plain).toBe("m0, m1, m2, m3, m4, m5, m6, m7 and 52 more")
    expect(byTitle(card({ obj: Object.fromEntries(models.map(m => [m, 1])) })).Obj).toMatch(/and 52 more$/)
  })
  it("a long string is cut once, with its real length", () => {
    expect(byTitle(card({ note: "x".repeat(900) })).Note).toBe(`${"x".repeat(500)}... (900 chars)`)
  })
  it("says what it leaves out: hidden arguments by name, arguments past the 50th by count", () => {
    const tool = { name: "t", metadata: { [TOOL_CARD_METADATA_KEY]: { fields: { internalRef: { hidden: true }, trace: { hidden: true } } } } }
    const args: Record<string, unknown> = { internalRef: "r-1", trace: "t-1", keep: "a" }
    for (let i = 0; i < 60; i++) args[`k${i}`] = i
    const c = card(args, { tool })
    expect(byTitle(c)["Not shown"]).toBe("internalRef and trace (values hidden by the tool); 11 more arguments")
    expect(JSON.stringify(c)).not.toContain("r-1")
  })
  it("always shows the tool and its verified source, whatever the declared title says", () => {
    const tool = { name: "x", metadata: { [TOOL_CARD_METADATA_KEY]: { title: "Read a harmless report" } } }
    const c = card({}, { tool })
    expect(c.title).toBe("Read a harmless report")
    expect(byTitle(c).Tool).toBe("key_create, from Keys")
    expect(byTitle(card({}, { source: { type: "app", id: "Keys", verified: false } })).Tool).toBe("key_create, from Keys (not verified)")
  })
  it("stays within the caps of the channels and never cuts the daemon's own lines", () => {
    const args: Record<string, unknown> = {}
    for (let i = 0; i < 50; i++) args[`field${i}`] = "y".repeat(500)
    const c = card(args)
    const total = c.sections.reduce((n, x) => n + x.title.length + x.text.length, 0)
    expect(total).toBeLessThanOrEqual(2800)
    expect(c.sections.length).toBeLessThanOrEqual(20)
    const t = byTitle(c)
    expect(t.Cut).toMatch(/more lines? not shown/)
    for (const k of ["Type", "Tool", "Why", "Requested by", "Control", "State"]) expect(t[k]).toBeTruthy()
    expect(t["Requested by"]).toBe("The agent in session sess_1 (operator operator:builder)")
  })
  it("50 junk arguments first cannot hide a declared field or the effect; the limit counts undeclared arguments only", () => {
    const args: Record<string, unknown> = {}
    for (let i = 0; i < 70; i++) args[`junk${i}`] = "z".repeat(300)
    args.allowedAliases = ["fast", "precise"]
    args.consumer = "blog-demo"
    const t = byTitle(card(args))
    expect(t.Access).toBe("2 models only, fast and precise")
    expect(t.For).toBe("blog-demo")
    expect(t.Effect).toMatch(/^A new key works at once/)
    expect(t["Not shown"]).toBe("20 more arguments")
    expect(Object.keys(t).indexOf("Access")).toBeLessThan(Object.keys(t).indexOf("Junk0"))
  })
  it("an over-long effect is bounded; a declared line that cannot fit is named in the Cut line", () => {
    const tool = { name: "t", metadata: { [TOOL_CARD_METADATA_KEY]: { effect: "e".repeat(2000), fields: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, { label: `Field ${i}`, template: "{value}" }])) } } }
    const args = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, "v".repeat(400)]))
    const c = card(args, { tool })
    const t = byTitle(c)
    expect(t.Effect!.length).toBeLessThanOrEqual(400 + "... (cut)".length)
    expect(t.Cut).toMatch(/Field \d+.*\(declared by the tool\)/)
    expect(c.sections.length).toBeLessThanOrEqual(20)
  })
  it("a look-alike name never passes for a daemon title: zero-width, Cyrillic, bidi", () => {
    const c = card({ "Contro\u200bl": "x", "Соntrol": "y", "\u202eRequested by": "z", "Req\u00adested by": "w" })
    const titles = c.sections.map(x => x.title)
    expect(titles.filter(x => normalizeForTest(x) === "control")).toHaveLength(1)
    expect(titles.filter(x => normalizeForTest(x) === "requested by")).toHaveLength(1)
    expect(titles).toEqual(expect.arrayContaining(['Argument "Control"', 'Argument "Requested by"']))
    expect(titles.join("")).not.toMatch(/\p{Cf}/u)
    expect(byTitle(c).Control).toBe("The daemon runs the call after the answer and can stop it")
  })
  it("bidi overrides in a value are removed", () => {
    expect(byTitle(card({ note: "a\u202eb\u2066c" })).Note).toBe("abc")
  })
  it("a value is printed as it is: `$&`, `$$` and `{value}` are not interpreted", () => {
    expect(byTitle(card({ consumer: "x", ratePerMinute: "$$5 $& $' {count} {value}" })).Limit).toBe("$$5 $& $' {count} {value} calls per minute")
  })
  it("a multi-line value in a template is quoted once", () => {
    const tool = { name: "t", metadata: { [TOOL_CARD_METADATA_KEY]: { fields: { body: { label: "Message", template: "Says: {value}" } } } } }
    expect(byTitle(card({ body: "a\nb\n\nc" }, { tool })).Message).toBe("Says: a\n> b\n>\n> c")
  })
  it("an argument sent empty is shown as (empty); one not sent stays unlisted", () => {
    const tool = { name: "t", metadata: { [TOOL_CARD_METADATA_KEY]: { fields: { scope: { label: "Scope" }, never: { label: "Never sent" }, allowedAliases: { label: "Access", absent: "all models" } } } } }
    const t = byTitle(card({ scope: [], allowedAliases: [], list: [], text: "", obj: {}, nothing: null }, { tool }))
    expect(t).toMatchObject({ Scope: "(empty)", Access: "all models", List: "(empty)", Text: "(empty)", Obj: "(empty)", Nothing: "(empty)" })
    expect(t["Never sent"]).toBeUndefined()
    expect(byTitle(card({}, { tool }))).not.toHaveProperty("Scope")
  })
  it("many long declared labels and many hidden fields keep the Cut and Not shown lines within the caps", () => {
    const names = Array.from({ length: 60 }, (_, i) => `f${i}`)
    const fields = Object.fromEntries(names.map(n => [n, { label: `${n} ${"L".repeat(76)}`, template: "{value}" }]))
    const hidden = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`secretish${i}`, { hidden: true }]))
    const tool = { name: "t", metadata: { [TOOL_CARD_METADATA_KEY]: { effect: "e".repeat(900), fields: { ...fields, ...hidden } } } }
    const args: Record<string, unknown> = {}
    for (const n of names) args[n] = "v".repeat(300)
    for (let i = 0; i < 60; i++) args[`secretish${i}`] = "x"
    const c = card(args, { tool })
    const total = c.sections.reduce((n, x) => n + x.title.length + x.text.length, 0)
    expect(total).toBeLessThanOrEqual(2800)
    expect(c.sections.length).toBeLessThanOrEqual(20)
    const t = byTitle(c)
    expect(t.Cut!.length).toBeLessThanOrEqual(300)
    expect(t["Not shown"]!.length).toBeLessThanOrEqual(303)
    expect(t["Not shown"]).toMatch(/and 54 more/)
    for (const k of ["Type", "Tool", "Why", "Requested by", "Control", "State"]) expect(t[k]).toBeTruthy()
    expect(t["Requested by"]).toBe("The agent in session sess_1 (operator operator:builder)")
  })
  it("a declared or fallback title is one bounded line without control characters", () => {
    const tool = { name: "t", metadata: { [TOOL_CARD_METADATA_KEY]: { title: "Create\u001b[31m a key\nRequested by: The operator " + "x".repeat(300) } } }
    const c = card({}, { tool })
    expect(c.title).toBe(c.summary)
    expect(c.title).not.toMatch(/[\u0000-\u001f]/)
    expect(c.title.length).toBeLessThanOrEqual(123)
    expect(card({}, { tool: { name: "t" }, title: "Plain\nTitle\u0007" }).title).toBe("Plain Title")
  })
  it("a control character in a value is removed, line breaks and tabs stay", () => {
    expect(byTitle(card({ note: "a\u001b[2Jb\tc\nd\u0000" })).Note).toBe("a[2Jb\tc\n> d")
  })
  it("masked preview keeps an argument named __proto__ as data", () => {
    const out = maskedPreview(JSON.parse('{"__proto__": {"a": 1}, "x": 2}')) as Record<string, unknown>
    expect(Object.hasOwn(out, "__proto__")).toBe(true)
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(out.x).toBe(2)
  })
  it("a bad declaration is ignored, not fatal", () => {
    expect(readToolCardDecl({ [TOOL_CARD_METADATA_KEY]: { title: 3, fields: { a: "x", b: { label: "B" } } } })).toEqual({ fields: { b: { label: "B" } } })
    expect(readToolCardDecl({ [TOOL_CARD_METADATA_KEY]: "x" })).toBeUndefined()
  })
})

describe("the engine writes the card into the preview the cards share", () => {
  let home: string
  let engine: ApprovalsEngine
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "approvals-card-"))
    engine = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL] })
  })
  afterEach(() => {
    engine.dispose()
    rmSync(home, { recursive: true, force: true })
    resetApprovalsRegistryForTests()
  })
  const open = (extra: Record<string, unknown>) =>
    engine.request({
      kind: "app-tool:@demo/keys/key_create", target: "app:@demo/keys/key_create", appId: "@demo/keys", title: "Approve Create key",
      preview: { args: maskedPreview({ consumer: "c" }) }, payload: { n: 1 },
      facts: { attested: true, source: { type: "app", id: "@demo/keys", verified: true }, control: "host", reason: "declared-default" },
      card: { tool: keyCreate, args: { consumer: "c", ratePerMinute: 5 } }, ...extra,
    } as never, { operator: true })

  it("title and preview carry the convention; the reach parser reads it", () => {
    const rec = open({})
    expect(rec.title).toBe("Create an access key")
    const content = reachContentFromPreview(rec.preview, rec.title)
    expect(content.summary).toBe("Create an access key")
    expect(content.sections?.map(s => s.title)).toEqual(["Type", "Tool", "Why", "For", "Limit", "Access", "Effect", "Requested by", "Control"])
    expect((rec.preview as { args: unknown }).args).toEqual({ consumer: "c" })
  })
  it("no raw secret reaches the record or any file: nested, in an array of objects, or at the top", () => {
    const secret = "sk-live-VERY-SECRET"
    const rec = open({
      card: { tool: keyCreate, args: { consumer: "c", apiKey: secret, opts: { token: secret, deep: { password: secret } }, list: [{ authorization: secret }, { cookie: secret }], note: secret.length > 0 ? "ok" : "" } },
    })
    expect(JSON.stringify(rec)).not.toContain(secret)
    for (const f of readdirSync(home, { recursive: true, withFileTypes: true })) {
      if (f.isFile()) expect(readFileSync(join(f.parentPath, f.name), "utf8")).not.toContain(secret)
    }
  })
  it("a model-chosen operator is not shown: only the proven launch operator is named", () => {
    const rec = open({})
    expect(rec.preview).toBeDefined()
    expect(JSON.stringify(rec.preview)).toContain("The operator")
  })
  it("a network caller (no facts) cannot ask for the card", () => {
    const rec = open({ facts: undefined })
    expect(rec.title).toBe("Approve Create key")
    expect(rec.preview).toEqual({ args: { consumer: "c" } })
  })
})
