import { describe, expect, it } from "vitest"

import type { OwnerAppFacts, OwnerToolCard } from "../../owner-opening/decide.js"
import { ownerOpensNote, ownerOpensOf, ownerOpensOfFrontMatter, remoteOpenWarnings } from "../owner-opens.js"

const readCard: OwnerToolCard = { riskLevel: 0, costClass: "trivial", approval: "auto", mutates: [], tags: [] }
const writeCard: OwnerToolCard = { riskLevel: 1, costClass: "trivial", approval: "auto", mutates: ["notes"], tags: [] }
type Facts = Pick<OwnerAppFacts, "uiTools" | "cards" | "exposes" | "cardsReadable">
const facts = (over: Partial<Facts> = {}): Facts => ({
  uiTools: ["note_pin", "note_list"],
  cards: new Map([["note_pin", writeCard], ["note_list", readCard]]),
  exposes: new Map(),
  cardsReadable: true,
  ...over,
})

describe("ownerOpensOfFrontMatter / ownerOpensOf", () => {
  it("reads ui.remote.open as plain ids and ignores what is not a list of strings", () => {
    expect(ownerOpensOfFrontMatter({ ui: { remote: { open: ["a", "", 3, "b"] } } })).toEqual(["a", "b"])
    expect(ownerOpensOfFrontMatter({ ui: { remote: { open: "a" } } })).toEqual([])
    expect(ownerOpensOfFrontMatter({})).toEqual([])
    expect(ownerOpensOf({ ui: { path: "x", remote: { open: ["a"] } } } as never)).toEqual(["a"])
    expect(ownerOpensOf(undefined)).toEqual([])
  })
})

describe("ownerOpensNote (what an update or a resync says)", () => {
  const rec = (open?: string[]) => ({ ui: { path: "x", ...(open ? { remote: { open } } : {}) } }) as never
  it("says nothing for an app that opens nothing", () => {
    expect(ownerOpensNote(rec(["a"]), rec())).toEqual({})
  })
  it("lists what is open, and `ownerOpensAdded` only when the update adds one", () => {
    expect(ownerOpensNote(rec(["a"]), rec(["a"]))).toEqual({ ownerOpens: ["a"] })
    expect(ownerOpensNote(rec(["a"]), rec(["a", "b"]))).toEqual({ ownerOpens: ["a", "b"], ownerOpensAdded: ["b"] })
    expect(ownerOpensNote(undefined, rec(["a"]))).toEqual({ ownerOpens: ["a"], ownerOpensAdded: ["a"] })
  })
})

describe("remoteOpenWarnings (install)", () => {
  it("is silent for a small write the host accepts", () => {
    expect(remoteOpenWarnings({ ui: { remote: { open: ["note_pin"] } } }, facts())).toEqual([])
  })
  it("warns for an entry that can never open: not in ui.tools, no card, closed host name, or approval", () => {
    const w = remoteOpenWarnings({ ui: { remote: { open: ["ghost", "config_set", "note_pin"] } } }, facts({ uiTools: ["note_pin", "config_set"] }))
    expect(w).toHaveLength(2)
    expect(w.join("\n")).toMatch(/"ghost".*ui\.tools/)
    expect(w.join("\n")).toMatch(/"config_set".*closed set/)
  })
  it("warns for an entry that ui.remote.close also lists, because close wins", () => {
    const w = remoteOpenWarnings({ ui: { remote: { open: ["note_pin"], close: ["note_pin"] } } }, facts())
    expect(w).toHaveLength(1)
    expect(w[0]).toMatch(/"note_pin".*ui\.remote\.close/)
  })
})
