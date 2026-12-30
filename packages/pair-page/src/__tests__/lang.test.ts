import { describe, expect, it } from "vitest"
import { detectLang } from "../lib/lang"
import { statusText } from "../lib/status-text"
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
    expect(telegramLanguage({ userAgent: "", hash: "", win: { Telegram: { WebApp: { initData } } } })).toBe("fr")
  })

  it("defaults to English without navigator or language info", () => {
    expect(detectLang()).toBe("en")
    expect(detectLang(null)).toBe("en")
    expect(detectLang(null, null)).toBe("en")
    expect(detectLang({})).toBe("en")
  })
})

describe("statusText", () => {
  it("keeps the English default for the not_paired and outdated screens", () => {
    const en = statusText("en")
    expect(en.notPaired.eyebrow).toBe("not paired")
    expect(en.notPaired.title).toBe("This phone isn't paired with that daemon")
    expect(en.notPaired.pairAgain).toBe("Pair again")
    expect(en.notPaired.seePairedDaemons).toBe("See paired daemons")
    expect(en.outdated.title).toBe("Pair this phone again")
    expect(en.outdated.forgetOldPairing).toBe("Forget the old pairing")
  })

  it("translates the not_paired and outdated screens and buttons to French", () => {
    const fr = statusText("fr")
    expect(fr.notPaired.eyebrow).toBe("appareil non appairé")
    expect(fr.notPaired.title).toBe("Cet appareil n'est pas appairé à cet ordinateur")
    expect(fr.notPaired.body).toContain("nouveau QR code")
    expect(fr.notPaired.pairAgain).toBe("Refaire l'appairage")
    expect(fr.notPaired.seePairedDaemons).toBe("Voir les appareils appairés")
    expect(fr.outdated.eyebrow).toBe("appareil non appairé · appairage obsolète")
    expect(fr.outdated.title).toBe("Refais l'appairage de cet appareil")
    expect(fr.outdated.body("mon ordinateur")).toContain("mon ordinateur")
    expect(fr.outdated.forgetOldPairing).toBe("Oublier l'ancien appairage")
  })

  it("translates the shared instructions and Telegram notice", () => {
    const fr = statusText("fr")
    expect(fr.howToPair.lead).toBe("Sur l'ordinateur où tourne agentproto :")
    expect(fr.howToPair.scan).toContain("QR code")
    expect(fr.telegram.warning).toContain("Telegram")
    expect(fr.telegram.openInBrowser).toBe("Ouvrir dans le navigateur")
    expect(statusText("en").telegram.openInBrowser).toBe("Open in browser")
  })
})
