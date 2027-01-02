/**
 * The phone block of the Mail Triage stylesheet, as a contract.
 *
 * jsdom has no layout engine, so the card layout itself cannot be measured in
 * the DOM tests. What can be pinned is the shape of the phone rules the cards
 * rely on: which cell sits on which line, which target is 44 px high, which
 * text is smaller, and that no rule breaks a word in the middle. Each test
 * reads `mail-triage/ui/src/style.css` and fails when a rule is dropped or a
 * breaking one comes back.
 */
import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { JSDOM } from "jsdom"

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mail-triage")
const CSS = readFileSync(join(APP_DIR, "ui", "src", "style.css"), "utf8")

/** The one breakpoint the app treats as a phone: `@media(max-width:639px)`. */
const PHONE = "max-width:639px"

interface CssStyle {
  readonly length: number
  item(index: number): string
  getPropertyValue(name: string): string
}
interface CssRule {
  selectorText?: string
  style?: CssStyle
  media?: { mediaText: string }
  cssRules?: { readonly length: number; [index: number]: CssRule }
}
interface CssSheet {
  cssRules: { readonly length: number; [index: number]: CssRule }
}

interface Rule {
  selector: string
  declarations: Map<string, string>
}

/** Every rule that applies at phone width: the phone blocks, then the rules outside any media query. */
function phoneRules(): Rule[] {
  const dom = new JSDOM("<!doctype html><style></style>")
  const style = dom.window.document.querySelector("style") as unknown as { textContent: string; sheet: CssSheet }
  style.textContent = CSS.split("\n")
    .filter(line => !line.trim().startsWith("@import"))
    .join("\n")
  const out: Rule[] = []
  const phone: Rule[] = []
  const collect = (rule: CssRule, into: Rule[]) => {
    if (!rule.selectorText || !rule.style) return
    const declarations = new Map<string, string>()
    for (let i = 0; i < rule.style.length; i += 1) {
      const name = rule.style.item(i)
      declarations.set(name, rule.style.getPropertyValue(name).trim())
    }
    into.push({ selector: rule.selectorText.replace(/\s+/g, " ").trim(), declarations })
  }
  for (let i = 0; i < style.sheet.cssRules.length; i += 1) {
    const rule = style.sheet.cssRules[i]!
    const media = rule.media?.mediaText.replace(/\s+/g, "")
    if (media && rule.cssRules) {
      if (media.includes(PHONE)) for (let j = 0; j < rule.cssRules.length; j += 1) collect(rule.cssRules[j]!, phone)
      continue
    }
    collect(rule, out)
  }
  dom.window.close()
  // A phone rule wins over a same-selector rule declared outside a media query.
  return [...out, ...phone]
}

const RULES = phoneRules()

/** The declarations that win for one selector, the phone block last. */
function decl(selector: string): Map<string, string> {
  const merged = new Map<string, string>()
  for (const rule of RULES) if (rule.selector === selector) for (const [name, value] of rule.declarations) merged.set(name, value)
  return merged
}

const totalsRules = () => RULES.filter(r => r.selector.includes("data-slot=totals"))

describe("phone: one card per mail", () => {
  it("puts the sender and the age on the first line of the card", () => {
    expect(decl(".waiting td[data-col=from]").get("grid-row")).toBe("1")
    expect(decl(".waiting td[data-col=from]").get("grid-column")).toBe("1")
    expect(decl(".waiting td[data-col=age]").get("grid-row")).toBe("1")
    expect(decl(".waiting td[data-col=age]").get("grid-column")).toBe("2")
  })

  it("puts the subject, then the reason, then the reply state, on their own lines", () => {
    expect(decl(".waiting td[data-col=subject]").get("grid-row")).toBe("2")
    expect(decl(".waiting td[data-col=reason]").get("grid-row")).toBe("3")
    expect(decl(".waiting td[data-col=reply]").get("grid-row")).toBe("4")
    for (const col of ["subject", "reason", "reply"]) expect(decl(`.waiting td[data-col=${col}]`).get("grid-column")).toBe("1/-1")
  })

  it("keeps the reason smaller than the subject", () => {
    expect(decl(".waiting td[data-col=reason]").get("font-size")).toContain("--text-sm")
  })

  it("gives the tap target at least 44 px", () => {
    expect(decl(".waiting td[data-col=subject] a").get("min-height")).toBe("44px")
  })
})

describe("phone: the history totals", () => {
  it("stacks each total row instead of squeezing three columns into the width", () => {
    expect(decl("table[data-slot=totals] tbody tr").get("display")).toBe("grid")
    expect(decl("table[data-slot=totals] th[scope=row]").get("grid-column")).toBe("1/-1")
  })

  it("never breaks a word to make a number fit", () => {
    const breaking = totalsRules().filter(rule => [...rule.declarations].some(([name, value]) => /^(overflow-wrap|word-break|hyphens)$/.test(name) && /anywhere|break-all/.test(value)))
    expect(breaking.map(rule => rule.selector)).toEqual([])
    for (const selector of ["table[data-slot=totals] caption", "table[data-slot=totals] th[scope=row]", "table[data-slot=totals] td"]) {
      expect(decl(selector).get("word-break")).toBe("normal")
      expect(decl(selector).get("overflow-wrap")).toBe("normal")
    }
  })
})

describe("phone: long content and the fixed tab bar", () => {
  it("wraps a long URL, reference or rule query inside the page instead of widening it", () => {
    expect(decl(".content").get("overflow-wrap")).toBe("anywhere")
  })

  it("leaves room under the page for the fixed bottom tab bar", () => {
    const padding = decl(".content").get("padding-bottom") ?? ""
    expect(padding).toContain("var(--space-12)")
    expect(padding).toContain("var(--space-6)")
    expect(padding).toContain("env(safe-area-inset-bottom)")
  })

  it("stacks the agreement rules table into one card per tool", () => {
    expect(decl("table[data-slot=agreement-rules]").get("display")).toBe("block")
    expect(decl("table[data-slot=agreement-rules] tr").get("display")).toBe("grid")
    expect(decl("table[data-slot=agreement-rules] td[data-label]:before").get("content")).toBe('attr(data-label) " · "')
  })
})

describe("phone: readable thread and reachable actions", () => {
  it("separates two messages in a conversation", () => {
    expect(decl(".as-section .as-field[data-message]+.as-field[data-message]").get("border-top")).toContain("--color-border")
  })

  it("gives buttons and fields a 44 px touch target", () => {
    expect(decl(".btn").get("min-height")).toBe("44px")
    expect(decl(".as-section select").get("min-height")).toBe("44px")
    expect(decl(".as-section form[data-action=search] input").get("min-height")).toBe("44px")
    expect(decl(".as-section form[data-action=search] input").get("flex")).toMatch(/^1\b/)
  })

  it("puts the change request button on its own line under the mail", () => {
    expect(decl(".as-section li[data-mail]>[data-slot=mail-text]").get("display")).toBe("block")
    expect(decl(".as-section li[data-mail]>[data-action=request-change]").get("margin-top")).toContain("--space-2")
  })
})

describe("phone: the rights strip", () => {
  it("stays on one line instead of wrapping over the content", () => {
    expect(decl(".rights").get("flex-wrap")).toBe("nowrap")
    expect(decl(".rights").get("overflow-x")).toBe("auto")
  })
})
