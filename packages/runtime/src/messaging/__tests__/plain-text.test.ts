import { describe, expect, it } from "vitest"

import { plainJson, plainText } from "../plain-text.js"

/** What the agent CLI reads as a reference: its own pattern. */
const READ_AS_REFERENCE = /(^|[\s\u3002\u3001\uFF1F\uFF01])@(?!\s)(?!\u200b)(?=.)/

const BEFORE = ["", " ", "\n", "\r\n", "\t", "\u00a0", "\u2028", "\u3000", "\ufeff", "\u3002", "\u3001", "\uff1f", "\uff01", " @"]

describe("plainText", () => {
  it("leaves nothing that is read as a reference", () => {
    for (const before of BEFORE) {
      for (const target of ["notes.md", '"my notes.md"', "types/node", "~/x"]) {
        const text = `see${before}@${target}`
        expect(plainText(before === "" ? `@${target}` : text)).not.toMatch(READ_AS_REFERENCE)
        expect(plainJson({ [`${before}@${target}`]: [`a${before}@${target}`] })).not.toMatch(READ_AS_REFERENCE)
      }
    }
  })

  it("keeps, byte for byte, what is not read as a reference", () => {
    for (const text of [
      '{ "devDependencies": { "@types/node": "^22", "@agentproto/cli": "latest" } }',
      '"contributors": ["@octocat"], "author": "Jean <jean.dupont@example.com>"',
      "import x from '@scope/pkg' // (@octocat) `@types/node` a@b.fr mailto:a@b.fr",
      "a lone @ stays",
    ]) {
      expect(plainText(text)).toBe(text)
    }
    const data = { name: "@types/node", mail: "a@b.fr" }
    expect(plainJson(data)).toBe(JSON.stringify(data))
  })

  it("marks once", () => {
    expect(plainText(plainText("see @notes.md"))).toBe("see @\u200bnotes.md")
  })
})
