import { describe, expect, it } from "vitest"

import { isOfficialLink, pageCsp, prepareTestRequest, renderTestPage, TELEGRAM_SCRIPT_URL } from "../test-page.js"

describe("phone-connect trial page", () => {
  const req = prepareTestRequest({ language: "en" })
  const html = renderTestPage(req, { nonce: "N0NCE" })

  it("collects nothing: no form, no input, no editable field", () => {
    expect(html).not.toMatch(/<(form|input|textarea|select)\b/i)
    expect(html).not.toMatch(/contenteditable/i)
    expect(html).not.toMatch(/\bon[a-z]+\s*=/i) // no inline handler
  })

  it("shows a resume marker and the real official links of the prepared request", () => {
    expect(req.resumeMarker).toMatch(/^T-[0-9A-F]{6}$/)
    expect(html).toContain(req.resumeMarker)
    expect(req.links.length).toBeGreaterThan(0)
    for (const l of req.links) {
      expect(isOfficialLink(l.url)).toBe(true)
      expect(html).toContain(`href="${l.url}"`)
    }
    expect(prepareTestRequest().resumeMarker).not.toBe(prepareTestRequest().resumeMarker)
  })

  it("opens through Telegram.WebApp.openLink with try_browser, and offers an explicit way out", () => {
    expect(html).toContain("tg.openLink(url, { try_browser: true })")
    expect(html).toContain('id="fallback"')
    expect(html).toContain('target="_blank"')
    expect(html).toContain("deactivated")
  })

  it("only loads Telegram's own script, with the nonce, and every script carries it", () => {
    const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map(m => m[0])
    expect(scripts).toHaveLength(2)
    for (const s of scripts) expect(s).toContain('nonce="N0NCE"')
    expect(scripts[0]).toContain(TELEGRAM_SCRIPT_URL)
    expect(renderTestPage(req, { nonce: "n", telegramScript: false })).not.toContain("telegram.org")
    expect(pageCsp("n", false)).not.toContain("telegram.org/")
  })

  it("refuses a link that is not an official https link", () => {
    for (const url of ["http://claude.ai/login", "https://evil.test/claude.ai", "https://claude.ai.evil.test/", "https://user:pw@claude.ai/", "https://claude.ai:8443/", "javascript:alert(1)", "https://xclaude.ai/"]) {
      expect(isOfficialLink(url), url).toBe(false)
      expect(() => prepareTestRequest({ links: [{ id: "x", url }] })).toThrow(/official/)
    }
    expect(() => prepareTestRequest({ links: [] })).toThrow()
  })

  it("escapes what it prints and speaks French when asked", () => {
    const fr = renderTestPage(prepareTestRequest({ language: "fr", links: [{ id: 'a"b', url: "https://claude.ai/login?x=<y>&z=1", label: "<b>Claude</b>" }] }), { nonce: "n" })
    expect(fr).toContain('lang="fr"')
    expect(fr).toContain("&lt;b&gt;Claude&lt;/b&gt;")
    expect(fr).not.toContain("<b>Claude</b>")
    expect(fr).toContain("Repère")
  })
})
