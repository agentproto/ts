import { describe, expect, it } from "vitest"
import type { DeviceKind } from "../lib/device"
import { detectLang } from "../lib/lang"
import { notPairedCopy, pairingInstruction, statusText } from "../lib/status-text"
import { telegramLanguage } from "../lib/telegram"

describe("detectLang", () => {
  it("uses French when the browser language is French", () => {
    expect(detectLang({ language: "fr-FR" })).toBe("fr")
    expect(detectLang({ language: "fr" })).toBe("fr")
    expect(detectLang({ languages: ["fr-CA", "en-US"], language: "fr-CA" })).toBe("fr")
  })

  it("keeps English for English and other languages", () => {
    expect(detectLang({ language: "en-US" })).toBe("en")
    expect(detectLang({ language: "en-GB" })).toBe("en")
    expect(detectLang({ language: "de-DE", languages: ["de-DE"] })).toBe("en")
    expect(detectLang({ languages: ["en-US", "fr-FR"], language: "en-US" })).toBe("en")
  })

  it("uses the first supported browser preference", () => {
    expect(detectLang({ languages: ["de-DE", "fr-FR"], language: "de-DE" })).toBe("fr")
  })

  it("prefers the Telegram account language when it is known", () => {
    expect(detectLang({ language: "en-US" }, "fr")).toBe("fr")
    expect(detectLang({ language: "fr-FR" }, "en")).toBe("en")
    const env = {
      userAgent: "",
      hash: "",
      win: { Telegram: { WebApp: { initDataUnsafe: { user: { language_code: "fr" } } } } },
    }
    expect(telegramLanguage(env)).toBe("fr")
    expect(detectLang({ language: "en-US" }, telegramLanguage(env))).toBe("fr")
  })

  it("reads the Telegram language from initData when initDataUnsafe is absent", () => {
    const initData = new URLSearchParams({
      user: JSON.stringify({ id: 1, language_code: "fr" }),
    }).toString()
    expect(detectLang({ language: "en-US" }, telegramLanguage({ userAgent: "", hash: "", win: { Telegram: { WebApp: { initData } } } }))).toBe("fr")
  })

  it("defaults to English without navigator or language info", () => {
    expect(detectLang()).toBe("en")
    expect(detectLang(null)).toBe("en")
    expect(detectLang(null, null)).toBe("en")
    expect(detectLang({})).toBe("en")
  })
})

describe("statusText", () => {
  it("keeps the English default for the outdated screen", () => {
    const en = statusText("en")
    expect(en.outdated.title).toBe("Pair this phone again")
    expect(en.outdated.forgetOldPairing).toBe("Forget the old pairing")
  })

  it("translates the outdated screen and buttons to French", () => {
    const fr = statusText("fr")
    expect(fr.outdated.eyebrow).toBe("appareil non appairé · appairage obsolète")
    expect(fr.outdated.title).toBe("Refais l'appairage de cet appareil")
    expect(fr.outdated.body("mon ordinateur")).toContain("mon ordinateur")
    expect(fr.outdated.forgetOldPairing).toBe("Oublier l'ancien appairage")
  })

  it("translates the Telegram notice", () => {
    const fr = statusText("fr")
    expect(fr.telegram.warning).toContain("Telegram")
    expect(fr.telegram.openInBrowser).toBe("Ouvrir dans le navigateur")
    expect(statusText("en").telegram.openInBrowser).toBe("Open in browser")
  })
})

describe("simple not_paired screen copy", () => {
  const devices: DeviceKind[] = ["phone", "computer"]

  it("has a title, one instruction and one main button in both languages", () => {
    for (const lang of ["en", "fr"] as const) {
      for (const device of devices) {
        const deep = notPairedCopy(lang, device, true)
        expect(deep.eyebrow).toBeNull()
        expect(deep.title.length).toBeGreaterThan(0)
        expect(deep.instruction.length).toBeGreaterThan(0)
        expect(deep.button.length).toBeGreaterThan(0)
        const bare = notPairedCopy(lang, device, false)
        expect(bare.title).toBe(deep.title)
        expect(bare.instruction).toBe(deep.instruction)
        expect(bare.button).toBe(deep.button)
        expect(bare.eyebrow).toBeNull()
      }
    }
  })

  it("uses the exact French and English titles and buttons", () => {
    expect(notPairedCopy("fr", "phone", true).title).toBe("Relie ce navigateur à ton ordinateur")
    expect(notPairedCopy("en", "computer", true).title).toBe("Connect this browser to your computer")
    expect(notPairedCopy("fr", "computer", true).button).toBe("J'ai relié ce navigateur")
    expect(notPairedCopy("en", "phone", true).button).toBe("I've connected it")
  })

  it("speaks to this device kind: link on this device vs in this browser", () => {
    expect(notPairedCopy("fr", "phone", true).instruction).toContain("sur cet appareil")
    expect(notPairedCopy("fr", "computer", true).instruction).toContain("dans ce navigateur")
    expect(notPairedCopy("en", "phone", true).instruction).toContain("on this device")
    expect(notPairedCopy("en", "computer", true).instruction).toContain("in this browser")
  })

  it("names the real path to pairing (agentproto config, Remote tab, Pair a phone, the link)", () => {
    for (const lang of ["en", "fr"] as const) {
      for (const device of devices) {
        const instruction = pairingInstruction(lang, device)
        expect(instruction).toContain("agentproto config")
        expect(instruction).toContain("Remote")
        expect(instruction).toContain("Pair a phone")
        expect(instruction).toMatch(lang === "fr" ? /lien/ : /link/)
        expect(instruction).not.toMatch(/\bQR\b/i)
      }
    }
  })

  it("keeps the app sentence only for a deep link", () => {
    const deep = notPairedCopy("fr", "phone", true)
    const bare = notPairedCopy("fr", "phone", false)
    expect(deep.once).toBe("C'est à faire une seule fois. L'app s'ouvrira ensuite toute seule.")
    expect(bare.once).toBe("C'est à faire une seule fois.")
    expect(notPairedCopy("en", "phone", true).once).toBe(
      "You only need to do this once. The app will open on its own afterwards.",
    )
    expect(notPairedCopy("en", "phone", false).once).toBe("You only need to do this once.")
  })

  it("has no eyebrow, daemon word, terminal command, QR, fingerprint or storage diagnostic", () => {
    const forbidden = [
      /\bdaemon\b/i,
      /not paired/i,
      /appareil non appair/i,
      /terminal/i,
      /\$/,
      /agentproto pair offer/i,
      /agentproto pair confirm/i,
      /\bQR\b/i,
      /fingerprint/i,
      /empreinte/i,
      /storage/i,
      /stockage/i,
      /persisted/i,
    ]
    for (const lang of ["en", "fr"] as const) {
      for (const device of devices) {
        for (const deep of [true, false]) {
          const copy = notPairedCopy(lang, device, deep)
          const visible = [copy.title, copy.instruction, copy.once, copy.button].join(" ")
          for (const pattern of forbidden) expect(visible, `${lang}/${device}/${deep}: ${pattern}`).not.toMatch(pattern)
        }
      }
    }
  })

  it("reuses the simple instruction (no terminal command) for revoked and outdated", () => {
    for (const lang of ["en", "fr"] as const) {
      const text = statusText(lang)
      for (const device of devices) {
        const instruction = pairingInstruction(lang, device)
        for (const body of [text.revoked.body, text.outdated.body("mon ordinateur")]) {
          const visible = `${body} ${instruction}`
          expect(visible).not.toMatch(/agentproto pair offer|agentproto pair confirm|agentproto serve|\$ /i)
        }
      }
    }
  })
})
