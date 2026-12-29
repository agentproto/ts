import { describe, expect, it } from "vitest"
import { renderAuthReturnPage } from "../return-page.js"

describe("renderAuthReturnPage", () => {
  it("renders a success page with the locked-down headers", () => {
    const page = renderAuthReturnPage({ ok: true })
    expect(page.status).toBe(200)
    expect(page.body).toContain("Authorization complete")
    expect(page.headers["cache-control"]).toBe("no-store")
    expect(page.headers["referrer-policy"]).toBe("no-referrer")
    expect(page.headers["content-security-policy"]).toBe(
      "default-src 'none'; frame-ancestors 'none'"
    )
    expect(page.headers["content-type"]).toBe("text/html; charset=utf-8")
    expect(page.headers["x-content-type-options"]).toBe("nosniff")
  })

  it("renders a failure as an error status, never as a success", () => {
    const page = renderAuthReturnPage({ ok: false, message: "token exchange refused" })
    expect(page.status).toBe(400)
    expect(page.body).toContain("Authorization failed")
    expect(page.body).toContain("token exchange refused")
    expect(page.body).not.toContain("Authorization complete")
    expect(page.body).not.toContain("close this tab")
  })

  it("escapes every provider-supplied string", () => {
    const hostile = `<script>alert(1)</script>"'&`
    const page = renderAuthReturnPage({ ok: false, message: hostile, subject: hostile })
    expect(page.body).not.toContain("<script>")
    expect(page.body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;")
  })

  it("bounds the message length and flattens control characters", () => {
    const page = renderAuthReturnPage({ ok: false, message: `a\r\nb${"x".repeat(2000)}` })
    expect(page.body).not.toMatch(/[\r\n]b/)
    expect(page.body.length).toBeLessThan(1500)
  })

  it("falls back to a generic message when the provider text is empty", () => {
    expect(renderAuthReturnPage({ ok: false, message: "  " }).body).toContain("unknown error")
  })
})
