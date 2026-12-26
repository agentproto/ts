/**
 * What the Rules tab reads and shows, without a DOM. Hostile text in every field, every empty case said in words, and the preview's limits always on screen.
 * Every value is invented.
 */
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

import { readPreview, readRules } from "../approvals/ui/rules-read.js"
import { EMPTY_FORM, NOTIFY_UNSEEN_NOTE, draftSections, gestureOfForm, notifyNoteFor } from "../approvals/ui/draft-model.js"
import { NO_INPUT_NOTE, decisionText, noLayersText, noRulesText, renderPreview, renderRules } from "../approvals/ui/rules-render.js"
import { previewBody, rulesBody } from "./approvals-rules-fixtures.js"

const EVIL = `<img src=x onerror="alert(1)"><script>alert(2)</script>"'&`
const EVIL_JSON = JSON.stringify(EVIL).slice(1, -1)
const hostile = <T,>(v: T): T => JSON.parse(JSON.stringify(v).replaceAll("app:crm/send_mail", EVIL_JSON).replaceAll("owner", EVIL_JSON).replaceAll("drafter", EVIL_JSON).replaceAll("asks the owner", EVIL_JSON).replaceAll("web_click", EVIL_JSON)) as T
/** The daemon's text adds no tag of its own to the page: no `img`, no `script`, and what it wrote shows as text. */
const noInjection = (html: string): void => {
  expect(html).not.toMatch(/<img|<script/i)
  expect(html).toContain("&lt;img")
}

describe("reading the rules", () => {
  it("reads one row per rule with its layer, verdict, responders, exception and timeout", () => {
    const page = readRules(rulesBody())!
    expect(page.rules).toHaveLength(2)
    expect(page.rules[1]).toMatchObject({ target: "app:crm/send_mail", verdict: "deny", layer: "drafter", responders: [{ text: "all of (owner, delegate)" }], exception: { kind: "responders" }, timeoutMs: 30000 })
    expect(page.layers[1]).toMatchObject({ exception: { kind: "none" }, extends: "defaults" })
    expect(page.unreadableRules).toBe(0)
  })

  it("counts a row it cannot read, and refuses a body that is not the rules", () => {
    const page = readRules(rulesBody({ rules: [{ id: "x" }, ...(rulesBody().rules as unknown[])], layers: [3, ...(rulesBody().layers as unknown[])] }))!
    expect(page.rules).toHaveLength(2)
    expect(page.unreadableRules).toBe(1)
    expect(page.unreadableLayers).toBe(1)
    for (const bad of [undefined, null, "x", [], {}, rulesBody({ rules: "no" }), rulesBody({ provenance: { state: "odd" } }), rulesBody({ state: { configuration: "maybe", words: [] } }), rulesBody({ reports: "no" })]) {
      expect(readRules(bad)).toBeUndefined()
    }
  })
})

describe("showing the rules", () => {
  it("shows the provenance once, at the top, and says the author and date of a rule are not recorded", () => {
    const html = renderRules(readRules(rulesBody())!)
    expect(html.indexOf('class="prov"')).toBeLessThan(html.indexOf("<article"))
    expect(html.match(/class="prov"/g)).toHaveLength(1)
    expect(html).toMatch(/Sealed by owner through web_click on 2026-12-20/)
    expect(html).toMatch(/who wrote each rule, and when, is not recorded/)
  })

  it("shows what each rule asks, its exception, its timeout, and the hand-written rule with the effect it really has", () => {
    const html = renderRules(readRules(rulesBody())!)
    expect(html).toContain("all of (owner, delegate)")
    expect(html).toContain("may be admitted by owner")
    expect(html).toContain("30 s")
    expect(html).toContain("no responder of its own")
    expect(html).toContain("Written by hand in the configuration")
    expect(html).toContain("asks the owner for a call it names")
    expect(html).toContain("the configuration differs from the sealed copy")
  })

  it("flags a legacy rule and a rule it does not understand", () => {
    const rules = [{ ...(rulesBody().rules as Array<Record<string, unknown>>)[0], legacy: true, understood: false }]
    const html = renderRules(readRules(rulesBody({ rules }))!)
    expect(html).toMatch(/older setting/)
    expect(html).toMatch(/not understood: kept as written, never applied/)
  })

  it("never shows a mute empty list: every empty case says why", () => {
    const empty = (over: Record<string, unknown>) => renderRules(readRules(rulesBody({ rules: [], layers: [], handWritten: { state: "none" }, reports: [], ...over }))!)
    expect(empty({})).toContain("The sealed set holds no rule.")
    expect(empty({ provenance: { state: "absent" } })).toContain("No rule is sealed")
    expect(empty({ provenance: { state: "corrupt", reason: "bad hash" } })).toContain("the seal cannot be read")
    expect(empty({ state: { configuration: "unreadable", sealMissing: false, words: ["the configuration cannot be read"] } })).toContain("the configuration cannot be read")
    expect(noRulesText(readRules(rulesBody({ state: { configuration: "unreadable", sealMissing: false, words: [] } }))!)).toMatch(/configuration cannot be read/)
    expect(empty({ handWritten: { state: "unreadable", reason: "not JSON" } })).toContain("cannot be read: not JSON")
    expect(empty({ handWritten: { state: "none" } })).toContain("None.")
    const html = renderRules(readRules(rulesBody({ rules: [{ id: "x" }, { id: "y" }], handWritten: { state: "rules", rules: [{ id: "z" }] } }))!)
    expect(html).toContain("2 rules could not be read and are not shown.")
    expect(html).toContain("1 rule could not be read and is not shown.")
    expect(html).not.toContain("The sealed set holds no rule.")
  })

  it("says why no layer is shown, as it does for the rules", () => {
    const none = (over: Record<string, unknown>) => renderRules(readRules(rulesBody({ rules: [], layers: [], ...over }))!)
    expect(none({})).toContain("The sealed set holds no layer.")
    expect(none({ provenance: { state: "absent" } })).toContain("there is no layer to show")
    expect(none({ provenance: { state: "corrupt", reason: "x" } })).toContain("No layer could be shown: the seal cannot be read.")
    expect(none({ state: { configuration: "unreadable", sealMissing: false, words: [] } })).toContain("No layer could be shown: the configuration cannot be read.")
    expect(noLayersText(readRules(rulesBody())!)).toBe("The sealed set holds no layer.")
    const unread = renderRules(readRules(rulesBody({ layers: [3] }))!)
    expect(unread).toContain("1 layer could not be read and is not shown.")
    expect(unread).not.toContain("holds no layer")
    expect(unread).not.toContain("No layer is shown.")
  })

  it("inserts nothing it received without escaping it", () => {
    noInjection(renderRules(readRules(hostile(rulesBody({ state: { configuration: "readable", sealMissing: false, words: ["x <img src=x onerror=1>"] } })))!))
    noInjection(renderRules(readRules(hostile(rulesBody({ provenance: { state: "corrupt", reason: EVIL }, handWritten: { state: "unreadable", reason: EVIL } })))!))
  })
})

describe("the preview", () => {
  const kinds: Array<[string, Record<string, unknown>, RegExp]> = [
    ["pass", { kind: "pass", ruleIds: ["defaults:*"] }, /Would pass, judging by the agent and the tool alone, by defaults:\*/],
    ["a final refusal", { kind: "refuse", code: "rule_deny", rule: "drafter:app:crm/send_mail", ruleIds: [], final: true, exception: "none" }, /Would be refused \(rule_deny\), judging by the agent and the tool alone.*final: no exception can lift it/],
    ["a refusal with an exception", { kind: "refuse", code: "rule_deny", ruleIds: [], final: false, exception: ["owner"] }, /exception may be admitted by owner/],
    ["ask", { kind: "ask", responders: ["owner", "delegate"], fromDefaults: true, reason: "a rule asks" }, /Would ask owner, delegate, judging by the agent and the tool alone \(the default responders\)\. a rule asks/],
    ["ask by a rule", { kind: "ask", responders: ["owner"], fromDefaults: false, reason: "a rule asks", rule: "drafter:app:crm/send_mail" }, /Would ask owner, judging by the agent and the tool alone, by drafter:app:crm\/send_mail\. a rule asks/],
    ["the existing path", { kind: "path" }, /judging by the agent and the tool alone: it keeps its existing path/],
  ]
  it("says what would happen for every kind of decision, and ALWAYS what it takes for granted and cannot judge", () => {
    for (const [name, decision, re] of kinds) {
      const page = readPreview(previewBody({ decision }))!
      expect(decisionText(page), name).toMatch(re)
      const html = renderPreview(page)
      expect(html, name).toContain("This preview takes for granted")
      expect(html, name).toContain("This preview cannot judge")
      // Whatever the daemon lists, the page says that it gave no input and no command.
      expect(html, name).toContain(NO_INPUT_NOTE)
      expect(html, name).toContain("the rules that look at them were not evaluated")
      expect(html, name).toContain("the launchers of a real session")
      expect(html, name).toContain("the agent is read as launched by nobody")
    }
  })

  it("says whether a rule is written for the agent, including when that could not be established", () => {
    expect(renderPreview(readPreview(previewBody({ preview: { noOwnRule: "unknown" } }))!)).toMatch(/could not be established/)
    expect(renderPreview(readPreview(previewBody({ preview: { noOwnRule: true, note: "no rule of its own for this agent: the answer is the common one" } }))!)).toMatch(/the common one/)
    expect(renderPreview(readPreview(previewBody({ preview: { noOwnRule: false } }))!)).toMatch(/A rule is written for this agent/)
  })

  it("shows the daemon's notes on the target and its reports", () => {
    const html = renderPreview(readPreview(previewBody({ top: { categoryNote: "category was given by the caller", createdToolNote: "a created tool is always asked" }, preview: { reports: [{ code: "unsealed_change", message: "unsealed copy differs" }] } }))!)
    expect(html).toContain("category was given by the caller")
    expect(html).toContain("a created tool is always asked")
    expect(html).toContain("unsealed copy differs")
  })

  it("does not read a body that lacks its limits, or a decision it does not know", () => {
    for (const bad of [previewBody({ preview: { assumed: [] } }), previewBody({ preview: { notForeseen: undefined } }), previewBody({ preview: { noOwnRule: "maybe" } }), previewBody({ decision: { kind: "teleport" } }), { ok: true }, null]) {
      expect(readPreview(bad)).toBeUndefined()
    }
  })

  it("inserts nothing it received without escaping it", () => {
    const html = renderPreview(readPreview(hostile(previewBody({ decision: { kind: "ask", responders: ["owner"], fromDefaults: false, reason: "asks the owner" }, preview: { reports: [{ message: "app:crm/send_mail" }] }, top: { categoryNote: "drafter" } })))!)
    noInjection(html)
  })
})

describe("long identifiers", () => {
  it("an agent of `operator:` and a key of 120 characters, and a rule id of a 120-character layer and a 300-character pattern, are shown whole", () => {
    const agent = `operator:${"k".repeat(120)}`
    const preview = readPreview(previewBody({ preview: { agent, decision: { kind: "refuse", code: "rule_deny", rule: `${"l".repeat(120)}:${"p".repeat(300)}`, ruleIds: [], final: false, exception: "none" } } }))!
    expect(preview.agent).toBe(agent)
    expect(decisionText(preview)).toContain(`${"l".repeat(120)}:${"p".repeat(300)}`)
    const layer = { name: "l".repeat(120), kind: "agent" }
    const rule = { id: `${"l".repeat(120)}:${"p".repeat(300)}`, layer, target: "p".repeat(300), understood: true, verdict: "deny" }
    const page = readRules(rulesBody({ rules: [rule] }))!
    expect(page.rules[0]!.id).toBe(rule.id)
    expect(page.rules[0]!.target).toBe(rule.target)
  })

  it("a longer one is cut where it can be seen, with an ellipsis", () => {
    const preview = readPreview(previewBody({ top: { target: "t".repeat(500) } }))!
    expect(preview.target.endsWith("…")).toBe(true)
    expect(preview.target.length).toBeLessThan(500)
    const page = readRules(rulesBody({ rules: [{ id: "i".repeat(600), layer: { name: "l", kind: "agent" }, target: "p".repeat(400), understood: true, verdict: "ask" }] }))!
    expect(page.rules[0]!.id.endsWith("…")).toBe(true)
    expect(page.rules[0]!.target.endsWith("…")).toBe(true)
  })
})

describe("the notify verdict", () => {
  it("reads a notify rule, and says a previewed pass writes a notice", () => {
    const [first] = rulesBody().rules as Record<string, unknown>[]
    const page = readRules(rulesBody({ rules: [{ ...first, verdict: "notify" }] }))!
    expect([page.rules[0]?.verdict, page.unreadableRules]).toEqual(["notify", 0])
    expect(renderRules(page)).toContain("verdict-notify")
    const noticed = readPreview(previewBody({ decision: { kind: "pass", ruleIds: ["defaults:*"], notice: true } }))!
    expect(decisionText(noticed)).toMatch(/Would pass, .*A notice would be written for you\. Notices are kept in notices\.json; the inbox does not show them yet\./)
    expect(decisionText(readPreview(previewBody({ decision: { kind: "pass", ruleIds: ["defaults:*"] } }))!)).not.toContain("notice")
  })

  it("says who a notify tells, and shows no asking for a rule that asks nobody", () => {
    const [first, second] = rulesBody().rules as Record<string, unknown>[]
    const shownFor = (rule: Record<string, unknown>) => renderRules(readRules(rulesBody({ rules: [rule], layers: [], handWritten: { state: "none" }, reports: [] }))!)
    const notify = shownFor({ ...second, verdict: "notify" })
    expect(notify).not.toMatch(/<dt>(Asks|Exception|Times out after)<\/dt>/)
    expect(notify).toContain(`<dt>Notifies</dt><dd>you, with a notice; nobody is asked. ${NOTIFY_UNSEEN_NOTE}</dd>`)
    expect(notify).toContain("<dt>No effect</dt>")
    expect(shownFor({ ...first, verdict: "notify" })).not.toContain("<dt>No effect</dt>")
    expect(shownFor({ ...first, verdict: "allow" })).not.toContain("<dt>Asks</dt>")
    expect(shownFor({ ...first, verdict: "deny" })).not.toContain("<dt>Asks</dt>")
    expect(shownFor(second!)).toContain("<dt>Asks</dt>")
    expect(shownFor(first!)).toContain("no responder of its own")
  })

  it("says in the draft that nothing shows the notices yet", () => {
    const draft = (verdict: "notify" | "allow") => draftSections({ gesture: { kind: "set", layer: { kind: "defaults" }, target: "app:crm/send_mail", verdict }, diff: { loosens: [], tightens: [], other: [], wide: [], more: 0 }, notJudged: [], block: "{}", cut: false, id: "d", expiresAt: 0 })
    expect(draft("notify").find(s => s.title === "The change")?.lines).toContain(NOTIFY_UNSEEN_NOTE)
    expect(JSON.stringify(draft("allow"))).not.toContain(NOTIFY_UNSEEN_NOTE)
  })

  it("shows the same line beside the form's verdict, and only for notify", () => {
    expect(["allow", "notify", "ask", "deny"].map(notifyNoteFor)).toEqual(["", NOTIFY_UNSEEN_NOTE, "", ""])
    const page = readFileSync(new URL("../approvals/ui/index.html", import.meta.url), "utf8")
    expect(page).toMatch(/id="draft-verdict">.*<\/select><\/label>\s*<p class="note" id="draft-notify-note" hidden>/)
  })

  it("is a verdict the form can send, with no responder and no exception", () => {
    const form = { ...EMPTY_FORM, layerKind: "defaults" as const, target: "app:crm/send_mail", verdict: "notify" as const, responders: "owner", exception: "owner" }
    expect(gestureOfForm(form)).toEqual({ ok: true, gesture: { kind: "set", layer: { kind: "defaults" }, target: "app:crm/send_mail", verdict: "notify" } })
  })
})

describe("conditional and unreadable rules", () => {
  const rows = rulesBody().rules as Array<Record<string, unknown>>
  const when = { allOf: [{ field: "git.branch", contains: EVIL }, { not: { field: "git.push_protected", eq: true } }] }
  const one = (over: Record<string, unknown>) => renderRules(readRules(rulesBody({ rules: [{ ...rows[0], verdict: "allow", ...over }], handWritten: { state: "none" } }))!)

  it("shows the whole condition, escaped, and never as a plain verdict", () => {
    const html = one({ listed: true, when })
    noInjection(html)
    expect(html).toContain("<dt>Condition</dt>")
    expect(html).toContain("git.push_protected")
    expect(html).toContain(">allow if</span>")
    expect(html).not.toContain(">allow</span>")
  })

  it("says why a rule cannot be read, with no verdict of its own", () => {
    const html = one({ verdict: "ask", rejected: `unknown fact ${EVIL}` })
    noInjection(html)
    expect(html).toContain("<dt>Cannot be read</dt>")
    expect(html).toContain(">cannot be read</span>")
    expect(html).not.toContain(">ask</span>")
  })

  it("prepares no removal for an entry of a list", () => {
    expect(one({})).toContain("prepare-removal")
    expect(one({ listed: true })).not.toContain("prepare-removal")
  })

  it("shows the condition and the reason of a hand-written rule too", () => {
    const hand = { id: "defaults:x", layer: { name: "defaults", kind: "defaults" }, target: "x", understood: true, verdict: "ask", effect: "asks" }
    const html = renderRules(readRules(rulesBody({ handWritten: { state: "rules", rules: [{ ...hand, when }, { ...hand, rejected: "an unknown verdict" }] } }))!)
    expect(html).toContain("<dt>Condition</dt>")
    expect(html).toContain("an unknown verdict")
  })

  it("counts a row whose condition is not one instead of showing it as plain", () => {
    expect(readRules(rulesBody({ rules: [{ ...rows[0], when: "always" }] }))!.unreadableRules).toBe(1)
  })
})
