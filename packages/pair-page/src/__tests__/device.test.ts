import { describe, expect, it } from "vitest"
import { isPhoneOrTablet } from "../lib/device"

describe("isPhoneOrTablet", () => {
  it("recognises phones and tablets", () => {
    for (const userAgent of [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36",
      "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 Chrome/130.0 Safari/537.36 Tablet",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36 Tablet",
      "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
    ]) {
      expect(isPhoneOrTablet({ userAgent }), userAgent).toBe(true)
    }
  })

  it("treats an iPadOS desktop user agent with touch points as a tablet", () => {
    expect(
      isPhoneOrTablet({
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15",
        maxTouchPoints: 5,
      }),
    ).toBe(true)
  })

  it("recognises computer browsers", () => {
    for (const userAgent of [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0 Safari/537.36",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36",
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36",
    ]) {
      expect(isPhoneOrTablet({ userAgent, maxTouchPoints: 0 }), userAgent).toBe(false)
    }
  })
})
