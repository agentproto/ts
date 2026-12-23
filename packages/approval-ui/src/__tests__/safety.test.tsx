import { cleanup, render, screen } from "@testing-library/react"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { ApprovalCard, ApprovalPage, cleanText, describePreview, FULL, safeHttpsUrl, stripHidden } from "../index.js"
import { item } from "./fixtures.js"

afterEach(cleanup)

const BIDI = "\u202e\u202d\u202a\u202b\u202c\u2066\u2067\u2068\u2069\u200e\u200f\u061c"
const INVISIBLE = "\u200b\u200c\u200d\u2060\ufeff\u00ad"

describe("hostile text is only ever text", () => {
  const hostile = '<img src=x onerror="alert(1)"><script>alert(2)</script><b>bold</b>'

  it("tags in the title, the summary, a section and the target are shown, never parsed", () => {
    render(
      <ApprovalPage
        approval={item({
          title: hostile,
          target: hostile,
          preview: { summary: hostile, sections: [{ title: hostile, text: hostile }] },
        })}
      />,
    )
    expect(document.querySelector("img")).toBeNull()
    expect(document.querySelector("script")).toBeNull()
    expect(document.querySelector("b")).toBeNull()
    expect(document.body.textContent).toContain("<script>alert(2)</script>")
  })

  it("a javascript: link is not rendered as a link; an https one is, with its host", () => {
    render(
      <ApprovalPage
        approval={item({
          preview: {
            summary: "s",
            links: [
              { label: "bad", url: "javascript:alert(1)" },
              { label: "data", url: "data:text/html,<script>1</script>" },
              { label: "plain http", url: "http://example.com/x" },
              { label: "creds", url: "https://user:pw@example.com/x" },
              { label: "protocol-relative", url: "//example.com" },
              { label: "good", url: "https://docs.example.com/page" },
            ],
          },
        })}
      />,
    )
    const links = [...document.querySelectorAll("a")]
    expect(links.map(a => a.getAttribute("href"))).toEqual(["https://docs.example.com/page"])
    expect(links[0]!.getAttribute("rel")).toBe("noopener noreferrer")
    expect(links[0]!.getAttribute("target")).toBe("_blank")
    expect(links[0]!.textContent).toContain("docs.example.com")
    expect(document.body.innerHTML).not.toMatch(/javascript:/i)
  })

  it("bidi controls and invisible characters never reach the page", () => {
    const sneaky = `pay${BIDI}${INVISIBLE} 100 EUR\u0007\u0000`
    render(<ApprovalPage approval={item({ title: sneaky, target: sneaky, preview: { summary: sneaky, sections: [{ title: sneaky, text: sneaky }] } })} />)
    const text = document.body.textContent ?? ""
    for (const ch of BIDI + INVISIBLE + "\u0007\u0000") expect(text.includes(ch), `U+${ch.codePointAt(0)!.toString(16)}`).toBe(false)
    expect(text).toContain("pay 100 EUR") // text kept, hidden characters gone
    // Direction of untrusted text is isolated from the page.
    expect(document.querySelector('[dir="auto"]')).not.toBeNull()
  })

  it("very long text is cut, with no layout-breaking single line left in the DOM", () => {
    const long = "A".repeat(200_000)
    render(<ApprovalCard approval={item({ title: long, target: long, preview: { summary: long } })} />)
    expect((document.body.textContent ?? "").length).toBeLessThan(2_000)
    cleanup()
    render(<ApprovalPage approval={item({ title: long, preview: { summary: long, sections: [{ title: long, text: long }] } })} />)
    expect((document.body.textContent ?? "").length).toBeLessThan(8_000)
  })

  it("a long unbroken word may wrap anywhere (CSS rule is present)", () => {
    const css = readFileSync(join(__dirname, "..", "styles.css"), "utf8")
    expect(css).toMatch(/overflow-wrap:\s*anywhere/)
  })

  it("a hostile action label and a hostile origin id are text too", () => {
    render(
      <ApprovalCard
        approval={item({ source: { type: "app", id: hostile, verified: false } })}
        extraActions={[{ id: "x", label: hostile, run: () => {} }]}
      />,
    )
    expect(document.querySelector("img")).toBeNull()
    expect(screen.getByRole("button", { name: /<img/ })).toBeTruthy()
  })
})

describe("text helpers", () => {
  it("stripHidden keeps ordinary text and line breaks", () => {
    expect(stripHidden("a\nb\tc")).toBe("a\nb\tc")
    expect(stripHidden(`a${BIDI}b`)).toBe("ab")
  })
  it("cleanText folds whitespace and cuts by code point, never inside a surrogate pair", () => {
    expect(cleanText("  a \n  b  ", 10)).toBe("a b")
    const out = cleanText("😀".repeat(10), 3)
    expect(out).toBe("😀😀😀…")
  })
  it("safeHttpsUrl", () => {
    expect(safeHttpsUrl("https://a.example/x")?.hostname).toBe("a.example")
    for (const bad of ["http://a.example", "javascript:1", "https://", "ftp://a", "not a url", "https://u@a.example"]) {
      expect(safeHttpsUrl(bad), bad).toBeUndefined()
    }
  })
})

describe("the package holds no secret and reaches nothing", () => {
  const dir = join(__dirname, "..")
  const sources = readdirSync(dir)
    .filter(f => /\.(tsx?|css)$/.test(f))
    .map(f => [f, readFileSync(join(dir, f), "utf8")] as const)

  it("reads no network, storage, URL or console, and never sets HTML", () => {
    const forbidden = [
      /\bfetch\s*\(/, /XMLHttpRequest/, /WebSocket/, /EventSource/, /sendBeacon/,
      /localStorage/, /sessionStorage/, /indexedDB/, /document\.cookie/,
      /location\.(href|search|hash)/, /history\.(push|replace)State/,
      /console\./, /dangerouslySetInnerHTML/, /innerHTML/, /\beval\s*\(/, /new Function/,
      /setInterval/, /setTimeout/,
    ]
    for (const [file, text] of sources) {
      // Comments may name what the package does not do; only code counts.
      const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
      for (const re of forbidden) expect(code.match(re), `${file} uses ${re}`).toBeNull()
    }
  })

  it("has no token, ticket or secret field in what it reads or sends", () => {
    for (const [file, text] of sources) {
      // `category.secret` is the name of a type, not a credential.
      const code = text
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "")
        .replace(/"category\.secret"/g, "")
      expect(code.match(/\b(token|ticket|secret|authorization|bearer)\b/i), file).toBeNull()
    }
  })
})

describe("describePreview drops what it cannot show, and counts it", () => {
  it("keeps https links and bare names only, and says what it refused", () => {
    const m = describePreview(
      { summary: " ", links: [{ label: "x", url: "http://a" }], attachments: ["a.pdf", "../x", { name: "b.txt" }, 3] },
      "fallback",
      FULL,
    )
    expect(m.summary).toBeUndefined() // the fallback is the title
    expect(m.links).toEqual([])
    expect(m.files).toEqual(["a.pdf", "b.txt"])
    expect(m.leftOut).toMatchObject({ links: 1, files: 2 })
    expect(m.complete).toBe(false)
  })
})

describe("the stylesheet covers every class the components use", () => {
  it("each apui- class in the code has a rule", () => {
    const dir = join(__dirname, "..")
    const css = readFileSync(join(dir, "styles.css"), "utf8")
    const used = new Set<string>()
    for (const f of readdirSync(dir).filter(f => f.endsWith(".tsx"))) {
      for (const m of readFileSync(join(dir, f), "utf8").matchAll(/"([^"]*\bapui[\w-]*[^"]*)"/g)) {
        for (const c of m[1]!.split(/\s+/)) if (c.startsWith("apui")) used.add(c)
      }
    }
    const missing = [...used].filter(c => c !== "apui" && !css.includes(`.${c}`))
    expect(missing).toEqual([])
    // And no rule for a class nothing renders.
    const defined = [...css.matchAll(/\.(apui-[\w-]+)/g)].map(m => m[1]!)
    const dead = [...new Set(defined)].filter(c => !used.has(c))
    expect(dead).toEqual([])
  })
})
