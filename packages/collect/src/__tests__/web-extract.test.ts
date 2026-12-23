import { describe, expect, it } from "vitest"
import { parseHtml, walk } from "../connectors/html"
import { charsetOf, decodeHtml, extractArticle, normalizeDate } from "../connectors"

const words = "Some plain words about a subject that readers care about, written with care and enough length to count. "
const para = (n = 2) => `<p>${words.repeat(n)}</p>`
const page = (head: string, body: string, attrs = "") => `<!doctype html><html${attrs}><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`
const URL1 = "https://site.example.test/a/post"

describe("malformed input goes through a real HTML5 parser", () => {
  it("an unclosed comment swallows the rest, nothing throws", () => {
    const r = extractArticle(page("", `${para()}<!-- never closed ${para()}`), URL1)
    expect(r.extraction).toBe("ok")
    expect(r.text).not.toContain("never closed")
  })
  it("a script that contains '</scr' stays a script", () => {
    const html = page("", `<script>var s = "</scr" + "ipt>"; document.write("<p>injected paragraph</p>")</script>${para()}`)
    const r = extractArticle(html, URL1)
    expect(r.text).not.toContain("injected")
    expect(r.text).toContain("Some plain words")
  })
  it("a self-closed non-void tag opens an element, as HTML5 specifies", () => {
    const { root } = parseHtml(page("", `<div class="post"/>${para()}${para()}`))
    const div = [...walk(root)].find((e) => e.tag === "div")!
    // The slash is ignored: the paragraphs that follow are inside the div, not its siblings.
    expect(div.children.filter((c) => c.type === "element" && c.tag === "p")).toHaveLength(2)
    expect(extractArticle(page("", `<div class="post"/>${para()}${para()}`), URL1).extraction).toBe("ok")
  })
  it("CDATA in HTML is a bogus comment, not text", () => {
    const r = extractArticle(page("", `<![CDATA[ hidden data ]]>${para()}`), URL1)
    expect(r.text).not.toContain("hidden data")
    expect(r.extraction).toBe("ok")
  })
  it("decodes rare and numeric entities", () => {
    const r = extractArticle(page("", `<p>${words}Hearts &hearts; and &NotEqualTilde; and &#x1F600; and &ThickSpace; and &amp;amp; end, with &bogus; left alone.</p>`), URL1)
    expect(r.text).toContain("Hearts ♥ and ≂̸ and \u{1F600}")
    expect(r.text).toContain("&amp; end")
    expect(r.text).toContain("&bogus;")
  })
})

describe("the work is bounded", () => {
  it("a 5 MB whitespace bomb finishes fast and is flagged as cut", () => {
    const html = page("", `${para()}${" \n\t ".repeat(1_300_000)}`)
    const t0 = Date.now()
    const r = extractArticle(html.slice(0, 5 * 1024 * 1024), URL1, { inputTruncated: true })
    expect(Date.now() - t0).toBeLessThan(5000)
    expect(r.textTruncated).toBe(true)
    expect(r.notes).toContain("input_truncated")
    expect(r.text.length).toBeLessThan(10_000)
  })
  it("a 5 MB nested-div bomb finishes fast and does not overflow the stack", () => {
    const html = page("", `${para()}${"<div>".repeat(1_000_000)}`)
    const t0 = Date.now()
    const r = extractArticle(html, URL1)
    expect(Date.now() - t0).toBeLessThan(10_000)
    expect(r.extraction).toBe("ok")
    expect(r.notes).toContain("node_cap")
    expect(r.textTruncated).toBe(true)
  })
  it("stops rendering at the output cap, not after", () => {
    const html = page("", `<article>${para(3).repeat(3000)}</article>`)
    const r = extractArticle(html, URL1, { maxChars: 5000 })
    expect(r.text.length).toBeLessThanOrEqual(5000)
    expect(r.textTruncated).toBe(true)
    expect(r.notes).toContain("text_cap")
  })
  it("caps the links kept", () => {
    const anchors = Array.from({ length: 50 }, (_, i) => `<a href="https://l${i}.example.test/">link ${i}</a>`).join(" ")
    const r = extractArticle(page("", `${para()}<p>${words}${anchors}</p>`), URL1, { maxLinks: 10 })
    expect(r.outboundLinks).toHaveLength(10)
    expect(r.notes).toContain("link_cap")
  })
})

describe("encoding", () => {
  const cp1252 = (s: string) => Uint8Array.from(Array.from(s, (c) => (c === "é" ? 0xe9 : c.charCodeAt(0))))
  it("uses the header charset, then a meta, ignoring commented and unrelated metas", () => {
    const bytes = cp1252(`<html><head><!-- <meta charset="utf-16"> --><meta name="x" content="charset=utf-16"></head><body><p>café</p></body></html>`)
    expect(charsetOf(bytes, "text/html; charset=windows-1252")).toBe("windows-1252")
    expect(decodeHtml(bytes, "text/html; charset=windows-1252")).toContain("café")
    // No header: the unrelated and commented metas do not count, so UTF-8 is used.
    expect(charsetOf(bytes)).toBe("utf-8")
    const sniffed = cp1252(`<html><head><!-- <meta charset="utf-16"> --><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"></head><body><p>café</p></body></html>`)
    expect(decodeHtml(sniffed)).toContain("café")
  })
  it("a BOM wins over the header", () => {
    expect(charsetOf(Uint8Array.from([0xef, 0xbb, 0xbf, 0x41]), "text/html; charset=windows-1252")).toBe("utf-8")
  })
})

describe("challenge pages", () => {
  it("is blocked, not an article", () => {
    const r = extractArticle(page("<title>Just a moment...</title>", `<div class="cf-turnstile"></div><p>Checking your browser before accessing the site.</p>`), URL1)
    expect(r.extraction).toBe("blocked")
    expect(r.challenge).toBe(true)
  })
  it("a long real article that mentions a captcha is still an article", () => {
    const r = extractArticle(page("<title>On captcha design</title>", para(40)), URL1)
    expect(r.extraction).toBe("ok")
  })
})

describe("canonical trust", () => {
  const withCanonical = (href: string) => page(`<link rel="canonical" href="${href}">`, para())
  it("accepts the same host, www ignored", () => {
    expect(extractArticle(withCanonical("https://www.site.example.test/a/post-final"), URL1).canonicalUrl).toBe("https://www.site.example.test/a/post-final")
  })
  it("rejects another host, a subdomain pointing to its parent included", () => {
    const sub = "https://blog.site.example.test/a/post"
    expect(extractArticle(withCanonical("https://site.example.test/a/other"), sub).canonicalUrl).toBe(sub)
    expect(extractArticle(withCanonical("https://elsewhere.example.net/x"), URL1).canonicalUrl).toBe(URL1)
  })
  it("accepts a listed alias only", () => {
    const html = withCanonical("https://site.example.test/a/other")
    const sub = "https://blog.site.example.test/a/post"
    expect(extractArticle(html, sub, { canonicalAliases: ["site.example.test"] }).canonicalUrl).toBe("https://site.example.test/a/other")
  })
})

describe("dates", () => {
  it("rejects dates that do not exist", () => {
    expect(normalizeDate("2026-02-30")).toBeUndefined()
    expect(normalizeDate("2026-02-30T10:00:00Z")).toBeUndefined()
    expect(normalizeDate("2026-13-01")).toBeUndefined()
    expect(normalizeDate("2026-03-01T25:00:00Z")).toBeUndefined()
    expect(normalizeDate("2024-02-29")).toBe("2024-02-29")
    expect(normalizeDate("2026-02-29")).toBeUndefined()
  })
  it("reads a zone-less timestamp as UTC and keeps an offset", () => {
    expect(normalizeDate("2026-03-04T09:30:00")).toBe("2026-03-04T09:30:00Z")
    expect(normalizeDate("2026-03-04 09:30")).toBe("2026-03-04T09:30:00Z")
    expect(normalizeDate("2026-03-04T09:30:00+0100")).toBe("2026-03-04T09:30:00+01:00")
    expect(normalizeDate("2026-03-04T09:30:00.123Z")).toBe("2026-03-04T09:30:00Z")
  })
  it("never reads a text date in the host's zone", () => {
    expect(normalizeDate("March 4, 2026")).toBeUndefined()
    expect(normalizeDate("Wed, 04 Mar 2026 09:30:00 GMT")).toBe("2026-03-04T09:30:00Z")
  })
  it("an impossible candidate falls through to the next one", () => {
    const html = page(`<meta property="article:published_time" content="2026-02-30"><meta name="date" content="2026-02-27">`, para())
    expect(extractArticle(html, URL1).publishedAt).toBe("2026-02-27")
  })
})

describe("structured data", () => {
  const ld = (v: unknown, extra = "") => page(`<script type="application/ld+json">${JSON.stringify(v)}</script>${extra}`, para())
  it("date from JSON-LD alone, no OG metadata", () => {
    const r = extractArticle(ld({ "@type": "Article", datePublished: "2026-01-02T03:04:05+02:00" }), URL1)
    expect(r.publishedAt).toBe("2026-01-02T03:04:05+02:00")
  })
  it("resolves an author given by @id inside a graph", () => {
    const r = extractArticle(
      ld({ "@graph": [{ "@type": "Person", "@id": "#ada", name: "Ada Example", url: "https://site.example.test/people/ada" }, { "@type": "NewsArticle", author: { "@id": "#ada" } }] }),
      URL1,
    )
    expect(r.author).toBe("Ada Example")
    expect(r.authorUrl).toBe("https://site.example.test/people/ada")
  })
  it("follows mainEntity from a web page to its article", () => {
    const r = extractArticle(
      ld({ "@graph": [{ "@type": "WebPage", "@id": "#page", mainEntity: { "@id": "#art" } }, { "@type": "BlogPosting", "@id": "#art", author: "Bo Example", datePublished: "2025-05-05" }] }),
      URL1,
    )
    expect(r.author).toBe("Bo Example")
    expect(r.publishedAt).toBe("2025-05-05")
  })
  it("selects the article whose url matches the page, not the first", () => {
    const r = extractArticle(
      ld([
        { "@type": "Article", url: "https://site.example.test/other", author: "Wrong Person", datePublished: "2020-01-01" },
        { "@type": "Article", "@id": `${URL1}#article`, author: "Right Person", datePublished: "2026-06-06" },
      ]),
      URL1,
    )
    expect(r.author).toBe("Right Person")
    expect(r.publishedAt).toBe("2026-06-06")
  })
  it("attaches a rel=author profile only when it matches the chosen author", () => {
    const body = `<a rel="author" href="/people/someone-else">Someone Else</a>`
    const other = extractArticle(page("", `${body}${para()}`, ""), URL1)
    expect(other.author).toBe("Someone Else")
    expect(other.authorUrl).toBe("https://site.example.test/people/someone-else")
    const mismatch = extractArticle(ld({ "@type": "Article", author: "Chosen Name" }, body), URL1)
    expect(mismatch.author).toBe("Chosen Name")
    expect(mismatch.authorUrl).toBeUndefined()
  })
  it("a byline without any author metadata", () => {
    const r = extractArticle(page("", `<div class="byline">By <span>Dana Example</span></div>${para()}`), URL1)
    expect(r.author).toBe("Dana Example")
  })
})

describe("noise and editorial evidence", () => {
  it("drops related, share, newsletter, paywall and comment blocks inside the article", () => {
    const html = page(
      "",
      `<article>${para()}<div class="related-posts"><p>${words}RELATEDMARK</p></div><div class="share-bar"><p>${words}SHAREMARK</p></div><section id="newsletter"><p>${words}NEWSMARK</p></section><div class="paywall"><p>${words}PAYMARK</p></div><div id="comments"><p>${words}COMMENTMARK</p></div></article>`,
    )
    const r = extractArticle(html, URL1)
    for (const m of ["RELATEDMARK", "SHAREMARK", "NEWSMARK", "PAYMARK", "COMMENTMARK"]) expect(r.text).not.toContain(m)
    expect(r.extraction).toBe("ok")
  })
  it("a short but valid article (two paragraphs) is ok", () => {
    const r = extractArticle(page("", `<article><p>The council met on Tuesday and approved the new timetable after a long debate.</p><p>The first early crossings begin in May, officials said, and results will be published.</p></article>`), URL1)
    expect(r.extraction).toBe("ok")
  })
  it("a page made of links only is empty", () => {
    const items = Array.from({ length: 40 }, (_, i) => `<p><a href="/story/${i}">Headline number ${i} of the day with some more words</a></p>`).join("")
    expect(extractArticle(page("", `<main>${items}</main>`), URL1).extraction).toBe("empty")
  })
})

describe("links", () => {
  it("resolves against <base> before judging a fragment link", () => {
    const html = page(`<base href="https://other.example.test/dir/">`, `<p>${words}<a href="#top">up</a> <a href="page#part">part</a></p>${para()}`)
    const r = extractArticle(html, URL1)
    expect(r.outboundLinks).toEqual(["https://other.example.test/dir", "https://other.example.test/dir/page"])
  })
  it("a same-page anchor is dropped", () => {
    const r = extractArticle(page("", `<p>${words}<a href="#top">up</a> <a href="${URL1}#x">me</a></p>`), URL1)
    expect(r.outboundLinks).toEqual([])
  })
  it("keeps links inside <pre>", () => {
    const r = extractArticle(page("", `${para()}<pre>see <a href="https://code.example.test/x">this</a>\nand more</pre>`), URL1)
    expect(r.outboundLinks).toEqual(["https://code.example.test/x"])
  })
  it("counts only the links of the text that was kept", () => {
    const many = Array.from({ length: 30 }, (_, i) => `<p>${words}<a href="https://t${i}.example.test/">t${i}</a></p>`).join("")
    const r = extractArticle(page("", `<article>${many}</article>`), URL1, { maxChars: 1500 })
    expect(r.textTruncated).toBe(true)
    const present = r.outboundLinks.filter((l) => r.text.includes(`t${l.match(/t(\d+)\./)![1]}`))
    expect(r.outboundLinks.length).toBeGreaterThan(0)
    expect(r.outboundLinks.length).toBeLessThan(30)
    expect(present).toHaveLength(r.outboundLinks.length)
  })
})

describe("review follow-ups", () => {
  it("a recaptcha embedded in a comment form does not make a short article a challenge", () => {
    const html = page(`<script src="https://www.google.com/recaptcha/api.js"></script>`, `<article>${para()}</article><form id="comments"><div class="g-recaptcha" data-sitekey="k"></div></form>`)
    expect(extractArticle(html, URL1).extraction).toBe("ok")
  })
  it("an article of many short lines is ok", () => {
    const qa = Array.from({ length: 12 }, (_, i) => `<p>Q${i}: why does it work?</p><p>A${i}: because it does.</p>`).join("")
    expect(extractArticle(page("", `<article>${qa}</article>`), URL1).extraction).toBe("ok")
  })
  it("matches a relative @id reference to an absolute @id definition", () => {
    const ld = { "@graph": [{ "@type": "Person", "@id": `${URL1}#ada`, name: "Ada Example" }, { "@type": "Article", author: { "@id": "#ada" } }] }
    const html = page(`<script type="application/ld+json">${JSON.stringify(ld)}</script>`, para())
    expect(extractArticle(html, URL1).author).toBe("Ada Example")
  })
})

describe("parser work budget", () => {
  const MB = 1024 * 1024
  const bomb = (unit: string) => page("", unit.repeat(Math.floor((5 * MB) / unit.length)))
  it.each(["<p><b>x", "<b><p>", "<table><b><td>", "<a><div><b></a>"])("5 MiB of tangled markup %s ends in bounded time", (unit) => {
    const t0 = Date.now()
    const r = extractArticle(bomb(unit), URL1)
    expect(Date.now() - t0).toBeLessThan(12_000)
    expect(["empty", "ok"]).toContain(r.extraction)
  })
  it("gives up with `empty` and a note when the parser budget runs out", () => {
    const r = extractArticle(page("", para().repeat(500)), URL1, { maxParseOps: 200 })
    expect(r.extraction).toBe("empty")
    expect(r.notes).toContain("too_complex")
  })
})

describe("page furniture does not use the node budget", () => {
  it("prose after oversized navigation, footer and comments is still read", () => {
    const links = Array.from({ length: 20_000 }, (_, i) => `<li><a href="/p/${i}">Page ${i}</a></li>`).join("")
    const html = page("", `<nav><ul>${links}</ul></nav><div class="comments">${links}</div><article>${para()}${para()}</article><footer><ul>${links}</ul></footer>`)
    const r = extractArticle(html, URL1, { maxNodes: 3000 })
    expect(r.extraction).toBe("ok")
    expect(r.notes).not.toContain("node_cap")
    expect(r.text).toContain("Some plain words")
    expect(r.text).not.toContain("Page 1")
  })
})

describe("challenge regions", () => {
  it("a verification prompt in the footer of a real short article stays an article", () => {
    const html = page("", `<article>${para()}</article><footer><p>Verify you are human to post a comment.</p><div class="g-recaptcha" data-sitekey="k"></div></footer>`)
    expect(extractArticle(html, URL1).extraction).toBe("ok")
  })
  it("a real interstitial is a challenge", () => {
    const html = page("<title>Please wait</title>", `<form id="challenge-form"><div class="cf-turnstile"></div></form><p>Checking your browser.</p>`)
    expect(extractArticle(html, URL1).extraction).toBe("blocked")
  })
})

describe("structured data: explicit main entity", () => {
  it("the page object's mainEntity wins over an earlier article on the same URL", () => {
    const ld = [
      { "@type": "Article", url: URL1, author: "Decoy Person", datePublished: "2020-01-01" },
      { "@type": "WebPage", url: URL1, mainEntity: { "@type": "NewsArticle", author: "Main Person", datePublished: "2026-07-07" } },
    ]
    const r = extractArticle(page(`<script type="application/ld+json">${JSON.stringify(ld)}</script>`, para()), URL1)
    expect(r.author).toBe("Main Person")
    expect(r.publishedAt).toBe("2026-07-07")
  })
})

describe("charset prescan", () => {
  const latin = (s: string) => Uint8Array.from(Array.from(s, (c) => c.charCodeAt(0)))
  it("ignores a decoy meta inside a script, a comment or a title", () => {
    const real = `<meta http-equiv="content-type" content="text/html; charset=windows-1252">`
    for (const decoy of [`<script>document.write('<meta charset="utf-16">')</script>`, `<!-- <meta charset="utf-16"> -->`, `<title><meta charset="utf-16"></title>`, `<script>var a = "</scr" + "ipt>"; </script><style>/* <meta charset=utf-16> */</style>`]) {
      expect(charsetOf(latin(`<!doctype html><html><head>${decoy}${real}</head><body>caf\xe9</body></html>`))).toBe("windows-1252")
    }
  })
})

describe("text dates", () => {
  it("rejects a day that does not exist before converting", () => {
    expect(normalizeDate("Fri, 30 Feb 2026 09:30:00 GMT")).toBeUndefined()
    expect(normalizeDate("Feb 30, 2026 10:00 UTC")).toBeUndefined()
    expect(normalizeDate("Thu, 05 Mar 2026 09:30:00 GMT")).toBe("2026-03-05T09:30:00Z")
    expect(normalizeDate("Mar 5, 2026 25:00 UTC")).toBeUndefined()
  })
})

describe("pre blocks", () => {
  it("keep whitespace and links, and leave out hidden and noise elements", () => {
    const html = page("", `${para()}<pre>  first\n    indented <span hidden>HIDDENMARK</span><div class="share-bar">SHAREMARK</div><a href="https://code.example.test/x">link</a>\n</pre>`)
    const r = extractArticle(html, URL1)
    expect(r.text).toContain("  first\n    indented link")
    expect(r.text).not.toContain("HIDDENMARK")
    expect(r.text).not.toContain("SHAREMARK")
    expect(r.outboundLinks).toEqual(["https://code.example.test/x"])
  })
})

describe("link cap", () => {
  it("counts distinct URLs, so repeats do not use the budget", () => {
    const dup = `<a href="https://dup.example.test/">same</a> `.repeat(5000)
    const html = page("", `<p>${words}${dup}<a href="https://b.example.test/">b</a> <a href="https://c.example.test/">c</a></p>${para()}`)
    const r = extractArticle(html, URL1, { maxLinks: 3 })
    expect(r.outboundLinks).toEqual(["https://dup.example.test", "https://b.example.test", "https://c.example.test"])
    expect(r.notes).not.toContain("link_cap")
    const tight = extractArticle(html, URL1, { maxLinks: 2 })
    expect(tight.outboundLinks).toHaveLength(2)
    expect(tight.notes).toContain("link_cap")
  })
})

describe("review follow-ups (round 3)", () => {
  it("numeric dates that name a zone still convert, and impossible ones do not", () => {
    expect(normalizeDate("2026-03-04 09:30 GMT")).toBe("2026-03-04T09:30:00Z")
    expect(normalizeDate("2024-01-02 03:04:05 UTC")).toBe("2024-01-02T03:04:05Z")
    expect(normalizeDate("03/04/2026 09:30 UTC")).toBe("2026-03-04T09:30:00Z")
    expect(normalizeDate("02/30/2026 09:30 UTC")).toBeUndefined()
    expect(normalizeDate("2026-02-30 09:30 GMT")).toBeUndefined()
  })
  it("an empty comment <!--> does not hide the real charset meta", () => {
    const bytes = Uint8Array.from(Array.from(`<!doctype html><!--><meta charset="windows-1252"><p>caf\xe9`, (c) => c.charCodeAt(0)))
    expect(charsetOf(bytes)).toBe("windows-1252")
  })
  it("a search or login form is furniture, a form wrapping the whole page is not", () => {
    const furniture = extractArticle(page("", `<article>${para()}</article><form action="/search"><p>${words}SEARCHMARK</p></form>`), URL1)
    expect(furniture.text).not.toContain("SEARCHMARK")
    const wrapper = extractArticle(page("", `<form id="aspnetForm"><article>${para()}</article></form>`), URL1)
    expect(wrapper.extraction).toBe("ok")
  })
  it("a modal-wrapped interstitial with a title marker is blocked", () => {
    const html = page("<title>Attention Required! | Cloudflare</title>", `<div class="modal"><p>Please complete the security check to access the site.</p></div>`)
    expect(extractArticle(html, URL1).extraction).toBe("blocked")
  })
  it("a page over the parser budget is empty and names the reason, with no text claimed", () => {
    const r = extractArticle(page("", para().repeat(500)), URL1, { maxParseOps: 200 })
    expect(r.textTruncated).toBe(false)
    expect(r.notes).toEqual(["too_complex"])
  })
})

describe("final review items", () => {
  it("furniture nested deeper than the depth limit is still left out", () => {
    const deep = "<div>".repeat(260)
    const html = page("", `<article>${para()}</article>${deep}<nav><p>${words}NAVMARK</p></nav><div class="comments"><p>${words}COMMENTMARK</p></div>`)
    const r = extractArticle(html, URL1)
    expect(r.text).not.toContain("NAVMARK")
    expect(r.text).not.toContain("COMMENTMARK")
    expect(r.text).toContain("Some plain words")
  })

  it("a hidden recaptcha script does not turn a short article into a challenge", () => {
    const short = `<article><p>The council met on Tuesday and approved the new ferry timetable after a long debate, officials said.</p></article>`
    const hidden = extractArticle(page("", `${short}<div hidden><script src="https://www.google.com/recaptcha/api.js"></script></div>`), URL1)
    expect(hidden.extraction).toBe("ok")
    const footer = extractArticle(page("", `${short}<footer><script src="https://www.google.com/recaptcha/api.js"></script></footer>`), URL1)
    expect(footer.extraction).toBe("ok")
    // A head marker with almost no content is still a challenge.
    const real = extractArticle(page(`<script src="/cdn-cgi/challenge-platform/h/b/orchestrate.js"></script>`, `<p>Please wait.</p>`), URL1)
    expect(real.extraction).toBe("blocked")
  })

  it("a web page node's main entity wins over another object that also names one", () => {
    const ld = [
      { "@type": "Article", url: URL1, mainEntity: { "@type": "Article", author: "Decoy Person" } },
      { "@type": "ItemPage", url: URL1, mainEntity: { "@type": "NewsArticle", author: "Page Person" } },
    ]
    expect(extractArticle(page(`<script type="application/ld+json">${JSON.stringify(ld)}</script>`, para()), URL1).author).toBe("Page Person")
  })

  const latin = (s: string) => Uint8Array.from(Array.from(s, (c) => c.charCodeAt(0)))
  it("skips a declaration the decoder does not know and keeps scanning", () => {
    expect(charsetOf(latin(`<meta charset="x-bogus-charset"><meta charset="windows-1252">`))).toBe("windows-1252")
    expect(charsetOf(latin(`<meta charset="x-bogus">`))).toBe("utf-8")
    expect(charsetOf(latin("<p>x"), "text/html; charset=x-bogus")).toBe("utf-8")
  })
  it("reads a UTF-16 meta as UTF-8 and x-user-defined as windows-1252", () => {
    expect(charsetOf(latin(`<meta charset="utf-16">`))).toBe("utf-8")
    expect(charsetOf(latin(`<meta http-equiv="content-type" content="text/html; charset=UTF-16LE">`))).toBe("utf-8")
    expect(charsetOf(latin(`<meta charset="x-user-defined">`))).toBe("windows-1252")
  })
  it("needs a real boundary after </script", () => {
    expect(charsetOf(latin(`<script>x</scriptx><meta charset="windows-1251"></script><meta charset="windows-1252">`))).toBe("windows-1252")
    expect(charsetOf(latin(`<script>x</script ><meta charset="windows-1251">`))).toBe("windows-1251")
  })

  it("rejects every unrecognised or impossible text date shape", () => {
    expect(normalizeDate("2026/02/30 GMT")).toBeUndefined()
    expect(normalizeDate("2026/03/04 09:30 GMT")).toBe("2026-03-04T09:30:00Z")
    expect(normalizeDate("04-Mar-2026 GMT")).toBe("2026-03-04T00:00:00Z")
    expect(normalizeDate("2026.03.04 GMT")).toBe("2026-03-04T00:00:00Z")
    expect(normalizeDate("30-Feb-2026 GMT")).toBeUndefined()
    expect(normalizeDate("some words GMT")).toBeUndefined()
    expect(normalizeDate("tomorrow 10:00 UTC")).toBeUndefined()
    expect(normalizeDate("Wed, 04 Mar 2026 09:30:00 +2575")).toBeUndefined()
  })

  it("counts the linked text of a <pre> in the link density", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `<a href="https://l${i}.example.test/">https://l${i}.example.test/a-long-listed-address</a>`).join("\n")
    const r = extractArticle(page("", `<article><p>Links collected from the notes, kept short here for the test.</p><pre>${lines}</pre></article>`), URL1)
    expect(r.extraction).toBe("empty")
  })

  it("charges the link budget only for the blocks that are kept", () => {
    const first = `<p>${words}<a href="https://a.example.test/">a</a> <a href="https://b.example.test/">b</a></p>`
    const cutOff = `<p>${"More words in a long paragraph that crosses the text cap of this test. ".repeat(10)}${Array.from({ length: 8 }, (_, i) => `<a href="https://x${i}.example.test/">x</a>`).join(" ")}</p>`
    const r = extractArticle(page("", `<article>${first}${cutOff}</article>`), URL1, { maxChars: 300, maxLinks: 3 })
    expect(r.textTruncated).toBe(true)
    expect(r.outboundLinks).toEqual(["https://a.example.test", "https://b.example.test"])
    expect(r.notes).not.toContain("link_cap")
  })

  it("stops collecting distinct links at the memory guard, even when no block keeps them", () => {
    // The guard is max(8 * maxLinks, 5000) distinct links. Links without text sit in
    // empty blocks, which are not kept, so they never reach the link budget: only the
    // guard can report link_cap here. Small paragraphs keep the test fast.
    const extract = (distinct: number) => {
      const kept = `<p>${words}<a href="https://a.example.test/">a</a> <a href="https://b.example.test/">b</a></p>`
      const empty = Array.from({ length: distinct - 2 }, (_, i) => `${i % 50 === 0 ? "<p>" : ""}<a href="r${i}"></a>`).join("")
      return extractArticle(page("", `<article>${kept}${empty}</article>`), URL1, { maxLinks: 3 })
    }
    const atGuard = extract(5000)
    expect(atGuard.outboundLinks).toEqual(["https://a.example.test", "https://b.example.test"])
    expect(atGuard.notes).not.toContain("link_cap")
    const overGuard = extract(5001)
    expect(overGuard.outboundLinks).toEqual(atGuard.outboundLinks)
    expect(overGuard.notes).toContain("link_cap")
  })
})

describe("url size bounds", () => {
  it("a huge <base> is ignored and many short links stay cheap", () => {
    const base = `https://other.example.test/${"p/".repeat(500_000)}`
    // Twice the link cap. The time limit only catches a blow-up: this takes about
    // 0.2 s, and 20 000 links took 10 s on a busy CI runner.
    const links = Array.from({ length: 2_000 }, (_, i) => `<a href="r${i}">l</a>`).join(" ")
    const t0 = Date.now()
    const r = extractArticle(page(`<base href="${base}">`, `<p>${words}${links}</p>${para()}`), URL1)
    expect(Date.now() - t0).toBeLessThan(10_000)
    expect(r.notes).toContain("base_ignored")
    expect(r.outboundLinks.length).toBeLessThanOrEqual(1000)
    expect(r.outboundLinks.every((l) => l.length < 2048)).toBe(true)
    // With the base ignored, links resolve against the page itself.
    expect(r.outboundLinks[0]).toBe("https://site.example.test/a/r0")
  })
  it("skips a link longer than the cap and says so", () => {
    const long = `https://far.example.test/${"x".repeat(5000)}`
    const r = extractArticle(page("", `<p>${words}<a href="${long}">long</a> <a href="https://ok.example.test/">ok</a></p>${para()}`), URL1)
    expect(r.outboundLinks).toEqual(["https://ok.example.test"])
    expect(r.notes).toContain("url_too_long")
  })
  it("bounds the total length of the retained links", () => {
    const anchors = Array.from({ length: 100 }, (_, i) => `<a href="https://host${i}.example.test/${"y".repeat(100)}">l</a>`).join(" ")
    const r = extractArticle(page("", `<p>${words}${anchors}</p>${para()}`), URL1, { maxLinkBytes: 2000 })
    expect(r.outboundLinks.reduce((n, l) => n + l.length, 0)).toBeLessThanOrEqual(2000)
    expect(r.outboundLinks.length).toBeGreaterThan(0)
    expect(r.notes).toContain("link_bytes_cap")
  })
})
