/**
 * The rules composer (`mail-triage/lib/rules.mjs`) and the neutral starting
 * rules in `.agentproto/seed/`. Plain JS, no mailbox: every query is built
 * from data.
 */

import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
// @ts-expect-error plain .mjs module without declarations
import { composeRules } from "../../mail-triage/lib/rules.mjs"

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mail-triage")
const seed = (name: string) => readFileSync(join(APP_DIR, ".agentproto", "seed", name), "utf8")

type Family = { id: string; enabled: boolean; rank: number; query: string | null; cap: number; action: string; guard_applied: boolean; label_id: string | null }
const compose = (rules: unknown, settings?: unknown) =>
  composeRules(rules, settings) as { guard: string; never_file: string[]; families: Family[] }

const rules = () => ({
  order: ["b", "a"],
  guard: { terms: ["in:inbox", "-is:starred"] },
  never_file: ["is:important", "label:keep me"],
  families: [
    { id: "a", query: "category:promotions", action: "label", enabled: true },
    { id: "b", query: "from:(noreply@example.com)", enabled: true },
    { id: "c", query: "category:social", enabled: false },
  ],
})

describe("composeRules", () => {
  it("adds the guard and the never-file list to every enabled query", () => {
    const out = compose(rules())
    expect(out.guard).toBe("in:inbox -is:starred -is:important -(label:keep me)")
    for (const f of out.families.filter(f => f.enabled)) expect(f.query!.endsWith(out.guard)).toBe(true)
  })

  it("keeps the family query as written inside the composed one", () => {
    const out = compose(rules())
    expect(out.families.find(f => f.id === "a")!.query).toBe(`(category:promotions) ${out.guard}`)
  })

  it("follows the order, then appends families the order does not name", () => {
    expect(compose(rules()).families.map(f => `${f.id}:${f.rank}`)).toEqual(["b:0", "a:1", "c:2"])
  })

  it("applies the default cap and a per-family override", () => {
    const out = compose(rules(), { caps: { default: 100, overrides: { a: 250 } } })
    expect(out.families.map(f => [f.id, f.cap])).toEqual([["b", 100], ["a", 250], ["c", 100]])
  })

  it("composes no query for a switched-off family but still lists it", () => {
    const c = compose(rules()).families.find(f => f.id === "c")!
    expect(c).toMatchObject({ enabled: false, query: null })
  })

  it("adds the senders of a family as extra matches, still under the guard", () => {
    const r = rules()
    ;(r.families[0] as Record<string, unknown>).added_senders = ["someone@example.com", "news@example.org"]
    const out = compose(r)
    expect(out.families.find(f => f.id === "a")!.query).toBe(
      `((category:promotions) OR from:(someone@example.com OR news@example.org)) ${out.guard}`,
    )
  })

  it("drops only the guard terms for a family with guard:false, never the never-file list", () => {
    const r = rules()
    ;(r.families[0] as Record<string, unknown>).guard = false
    ;(r.families[0] as Record<string, unknown>).added_senders = ["bot@example.com"]
    const out = compose(r)
    const a = out.families.find(f => f.id === "a")!
    expect(a.query).toBe("((category:promotions) OR from:(bot@example.com)) -is:important -(label:keep me)")
    expect(a.query).not.toContain("in:inbox")
    expect(a.query).not.toContain("-is:starred")
    expect(a.guard_applied).toBe(false)
  })

  it("runs the base query alone with guard:false when the never-file list is empty", () => {
    const r = rules()
    r.never_file = []
    ;(r.families[0] as Record<string, unknown>).guard = false
    expect(compose(r).families.find(f => f.id === "a")!.query).toBe("category:promotions")
  })

  it("reports guard_applied false for a switched-off family", () => {
    const c = compose(rules()).families.find(f => f.id === "c")!
    expect(c).toMatchObject({ enabled: false, query: null, guard_applied: false })
  })

  it("applies the guard by default and says so", () => {
    const out = compose(rules())
    expect(out.families.filter(f => f.enabled).every(f => f.guard_applied)).toBe(true)
    expect(out.families.find(f => f.id === "b")!.query).toContain("in:inbox")
  })

  it("trims label_id, reads null as unset, and refuses a bad guard or label_id", () => {
    const r = rules()
    ;(r.families[0] as Record<string, unknown>).label_id = "Label_123"
    const out = compose(r)
    expect(out.families.find(f => f.id === "a")!.label_id).toBe("Label_123")
    expect(out.families.find(f => f.id === "b")!.label_id).toBeNull()
    ;(r.families[0] as Record<string, unknown>).label_id = "  Label_123  "
    expect(compose(r).families.find(f => f.id === "a")!.label_id).toBe("Label_123")
    ;(r.families[0] as Record<string, unknown>).label_id = null
    expect(compose(r).families.find(f => f.id === "a")!.label_id).toBeNull()
    ;(r.families[0] as Record<string, unknown>).guard = "no"
    expect(() => composeRules(r, {})).toThrow(/guard/)
    ;(r.families[0] as Record<string, unknown>).guard = true
    ;(r.families[0] as Record<string, unknown>).label_id = ""
    expect(() => composeRules(r, {})).toThrow(/label_id/)
  })

  it("refuses to compose without a guard", () => {
    const r = rules()
    r.guard.terms = []
    r.never_file = []
    expect(() => composeRules(r, {})).toThrow(/guard/)
  })

  it("refuses an unknown family in the order, a duplicate id and a bad cap", () => {
    expect(() => composeRules({ ...rules(), order: ["zzz"] }, {})).toThrow(/unknown family/)
    const dup = rules()
    dup.families.push({ id: "a", query: "x", enabled: true } as never)
    expect(() => composeRules(dup, {})).toThrow(/duplicate/)
    expect(() => composeRules(rules(), { caps: { default: 0 } })).toThrow(/cap/)
  })

  it("trims family ids, so order and duplicate checks see the same id", () => {
    const r = rules()
    ;(r.families[0] as { id: string }).id = " a "
    expect(compose(r).families.map(f => f.id)).toEqual(["b", "a", "c"])
    r.families.push({ id: "a", query: "x", enabled: true } as never)
    expect(() => composeRules(r, {})).toThrow(/duplicate/)
  })
})

describe("starting rules", () => {
  it("compose into one guarded query per family, in the declared order", () => {
    const out = compose(JSON.parse(seed("rules.json")), JSON.parse(seed("settings.json")))
    expect(out.families.map(f => f.id)).toEqual(["promotions", "social", "updates"])
    expect(out.families.every(f => f.enabled && f.query!.endsWith(out.guard) && f.cap === 100)).toBe(true)
    expect(out.families.every(f => f.action === "label")).toBe(true)
    expect(out.families.every(f => f.guard_applied)).toBe(true)
    expect(JSON.parse(seed("rules.json")).families.some((f: { guard?: boolean }) => f.guard === false)).toBe(false)
  })

  it("guard every family against billing, payment, account and key alerts, in English and French", () => {
    const out = compose(JSON.parse(seed("rules.json")), JSON.parse(seed("settings.json")))
    const term = /-subject:\(([^)]*)\)/.exec(out.guard)?.[1] ?? ""
    for (const word of ["billing", "payment failed", "account closed", "account suspended", "subscription paused", "api key", "secret key", "facturation", "paiement échoué", "compte suspendu", "clé api", "has been paused", "has been suspended", "has been closed", "a été suspendu", "a été clôturé", "a été mis en pause"]) {
      expect(term, word).toContain(word)
    }
    for (const f of out.families.filter(f => f.guard_applied)) expect(f.query!.endsWith(out.guard) && f.query!.includes("-subject:(billing OR"), f.id).toBe(true)
  })

  it("contain no address, no sender and no connection name", () => {
    const text = seed("rules.json") + seed("settings.json")
    expect(text).not.toMatch(/@/)
    expect(text).not.toMatch(/from:/i)
    const settings = JSON.parse(seed("settings.json"))
    expect(settings.connection).toBeNull()
    expect(settings.mailbox).toBeNull()
    expect(JSON.parse(seed("rules.json")).families.every((f: { added_senders: unknown[] }) => f.added_senders.length === 0)).toBe(true)
  })
})
