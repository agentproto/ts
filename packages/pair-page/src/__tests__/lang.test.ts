import { describe, expect, it } from "vitest"
import type { DeviceKind } from "../lib/device"
import { detectLang } from "../lib/lang"
import { notPairedCopy, otherWaysLink, PAIRING_DOCS_URL, pairingSteps, statusText } from "../lib/status-text"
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

  it("has a title, three numbered steps and one main button in both languages", () => {
    for (const lang of ["en", "fr"] as const) {
      for (const device of devices) {
        const deep = notPairedCopy(lang, device, true)
        expect(deep.eyebrow).toBeNull()
        expect(deep.title.length).toBeGreaterThan(0)
        expect(deep.steps).toHaveLength(3)
        for (const step of deep.steps) expect(step.length).toBeGreaterThan(0)
        expect(deep.button.length).toBeGreaterThan(0)
        const bare = notPairedCopy(lang, device, false)
        expect(bare.title).toBe(deep.title)
        expect(bare.steps).toEqual(deep.steps)
        expect(bare.button).toBe(deep.button)
        expect(bare.eyebrow).toBeNull()
      }
    }
  })

  it("uses the exact three steps in French and English", () => {
    expect(notPairedCopy("fr", "phone", true).steps).toEqual([
      "Sur ton ordinateur, ouvre l'app agentproto config, onglet Remote, puis clique sur « Pair a phone ».",
      "Copie le lien affiché et ouvre-le ici, dans ce navigateur.",
      "Sur l'ordinateur, confirme.",
    ])
    expect(notPairedCopy("fr", "computer", true).steps).toEqual([
      "Sur l'ordinateur où tourne agentproto, ouvre l'app agentproto config, onglet Remote, puis clique sur « Pair a phone ».",
      "Copie le lien affiché et ouvre-le ici, dans ce navigateur.",
      "Sur l'ordinateur, confirme.",
    ])
    expect(notPairedCopy("en", "phone", true).steps).toEqual([
      'On your computer, open the agentproto config app, go to the Remote tab, then click "Pair a phone".',
      "Copy the link it shows and open it here, in this browser.",
      "On the computer, confirm.",
    ])
    expect(notPairedCopy("en", "computer", true).steps).toEqual([
      'On the computer running agentproto, open the agentproto config app, go to the Remote tab, then click "Pair a phone".',
      "Copy the link it shows and open it here, in this browser.",
      "On the computer, confirm.",
    ])
  })

  it("uses the exact French and English titles and buttons", () => {
    expect(notPairedCopy("fr", "phone", true).title).toBe("Relie ce navigateur à ton ordinateur")
    expect(notPairedCopy("en", "computer", true).title).toBe("Connect this browser to your computer")
    expect(notPairedCopy("fr", "computer", true).button).toBe("J'ai relié ce navigateur")
    expect(notPairedCopy("en", "phone", true).button).toBe("I've connected it")
  })

  it("has the quiet other-ways link labels and the existing public pairing docs URL", () => {
    expect(notPairedCopy("fr", "phone", true).otherWays).toBe("Autres façons de relier")
    expect(notPairedCopy("en", "phone", true).otherWays).toBe("Other ways to connect")
    expect(PAIRING_DOCS_URL).toBe("https://agentproto.sh/docs/cli/guides/phone-pairing")
    expect(otherWaysLink("en")).toEqual({
      label: "Other ways to connect",
      href: PAIRING_DOCS_URL,
      target: "_blank",
      rel: "noopener noreferrer",
    })
    expect(otherWaysLink("fr")).toEqual({
      label: "Autres façons de relier",
      href: PAIRING_DOCS_URL,
      target: "_blank",
      rel: "noopener noreferrer",
    })
  })

  it("speaks to this device kind in step 1 and shares steps 2 and 3", () => {
    const frPhone = notPairedCopy("fr", "phone", true).steps
    const frComputer = notPairedCopy("fr", "computer", true).steps
    expect(frPhone[0]).toMatch(/^Sur ton ordinateur,/)
    expect(frComputer[0]).toMatch(/^Sur l'ordinateur où tourne agentproto,/)
    expect(frPhone.slice(1)).toEqual(frComputer.slice(1))
    expect(frPhone[1]).toBe("Copie le lien affiché et ouvre-le ici, dans ce navigateur.")
    expect(frPhone[2]).toBe("Sur l'ordinateur, confirme.")
    const enPhone = notPairedCopy("en", "phone", true).steps
    const enComputer = notPairedCopy("en", "computer", true).steps
    expect(enPhone[0]).toMatch(/^On your computer,/)
    expect(enComputer[0]).toMatch(/^On the computer running agentproto,/)
    expect(enPhone.slice(1)).toEqual(enComputer.slice(1))
    expect(enPhone[1]).toBe("Copy the link it shows and open it here, in this browser.")
    expect(enPhone[2]).toBe("On the computer, confirm.")
  })

  it("names the real path to pairing (agentproto config, Remote tab, Pair a phone, the link)", () => {
    for (const lang of ["en", "fr"] as const) {
      for (const device of devices) {
        const steps = pairingSteps(lang, device)
        expect(steps).toHaveLength(3)
        const instruction = steps.join(" ")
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
          const visible = [copy.title, ...copy.steps, copy.once, copy.button, copy.otherWays].join(" ")
          for (const pattern of forbidden) expect(visible, `${lang}/${device}/${deep}: ${pattern}`).not.toMatch(pattern)
        }
      }
    }
  })

  it("reuses the simple steps (no terminal command) for revoked and outdated", () => {
    for (const lang of ["en", "fr"] as const) {
      const text = statusText(lang)
      for (const device of devices) {
        const instruction = pairingSteps(lang, device).join(" ")
        for (const body of [text.revoked.body, text.outdated.body("mon ordinateur")]) {
          const visible = `${body} ${instruction}`
          expect(visible).not.toMatch(/agentproto pair offer|agentproto pair confirm|agentproto serve|\$ /i)
        }
      }
    }
  })

  it("revoked and outdated bodies no longer mention a QR code in either language", () => {
    for (const lang of ["en", "fr"] as const) {
      const text = statusText(lang)
      const bodies = [text.revoked.body, text.outdated.body("mon ordinateur")]
      for (const body of bodies) {
        expect(body).not.toMatch(/\bQR\b/i)
        expect(body).toMatch(lang === "fr" ? /suis ces étapes/ : /follow these steps/)
      }
    }
  })
})
