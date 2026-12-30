/** What an owner key reads carries no link token and no button value: what each mint produces, where it can sit, and the cost. */

import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { mintAppLinkSessionToken, mintAppLinkToken } from "../../link-token.js"
import { mintButtonValue } from "../button-value.js"
import { redactOwnerResult } from "../redact.js"

/** `{"v":1,"` in base64url: what every signed value starts with, and what the redaction looks for. */
const PREFIX = "eyJ2IjoxLCJ"

describe("redaction of signed values", () => {
  let dir: string
  let link: string
  let session: string
  let button: string

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "agentproto-redact-"))
    const keyPath = join(dir, "link-key")
    link = mintAppLinkToken({ appId: "@acme/notes", claims: { a: "1" }, ttlMs: 60_000, keyPath }).token
    session = mintAppLinkSessionToken({ appId: "@acme/notes", claims: { sessionId: "s" }, ttlMs: 60_000, keyPath }).token
    button = mintButtonValue({ app: "@acme/notes", account: "42", bot: "7", exp: 2_000_000_000, epoch: 0 }, join(dir, "button-key"))
  })
  afterAll(() => rm(dir, { recursive: true, force: true }))

  it("every mint still produces the prefix", () => {
    for (const value of [link, session]) expect(value.startsWith(PREFIX)).toBe(true)
    expect(button.startsWith(`obv1.${PREFIX}`)).toBe(true)
  })

  it("removes each value bare, after a line break, inside a URL and in nested JSON, and keeps the rest", () => {
    for (const value of [link, session, button]) {
      expect(redactOwnerResult(value)).toBe("[removed]")
      expect(redactOwnerResult(`line\n${value}\nnext`)).toBe("line\n[removed]\nnext")
      expect(redactOwnerResult(`open https://h.example/x?t=${value}&page=2`)).toBe("open https://h.example/x?t=[removed]&page=2")
      const nested = { content: [{ type: "text", text: JSON.stringify({ deep: [`a\n${value}`] }) }], structuredContent: { [value]: { b: [value] } } }
      const out = redactOwnerResult(nested)
      expect(JSON.stringify(out)).not.toContain(PREFIX)
      expect(JSON.parse(out.content[0]!.text)).toEqual({ deep: ["a\n[removed]"] })
      expect(out.structuredContent).toEqual({ "[removed]": { b: ["[removed]"] } })
    }
  })

  it("leaves nothing of a value cut in two, over two text blocks or two deltas", () => {
    for (const value of [link, session, button]) {
      const dot = value.lastIndexOf(".")
      const mac = value.slice(dot + 1)
      const inPayload = [value.indexOf(PREFIX) + PREFIX.length, value.indexOf(PREFIX) + 30, dot - 5]
      for (const cut of [...inPayload, dot]) {
        const [first, second] = [value.slice(0, cut), value.slice(cut)]
        const blocks = redactOwnerResult({ content: [{ type: "text", text: `see ${first}` }, { type: "text", text: `${second} end` }] })
        expect(blocks.content.map(c => c.text), `${cut}`).toEqual(["see [removed]", "[removed] end"])
        expect(JSON.stringify(redactOwnerResult([{ delta: first }, { delta: second }]))).not.toContain(mac)
      }
      // Cut just after the dot: the payload goes; 64 hex characters on their own are not told apart from any other digest.
      const after = redactOwnerResult([{ delta: value.slice(0, dot + 1) }, { delta: mac }])
      expect(after[0]!.delta).not.toContain(PREFIX)
      expect(after[1]!.delta).toBe(mac)
    }
    expect(redactOwnerResult("obv1.eyJ2Ij and more")).toBe("[removed] and more")
  })

  it("removes a signature with whatever run is in front of it, in every writing of the dot, and keeps the text readable", () => {
    const mac = "a1".repeat(32)
    for (const dot of [".", "%2E", "%2e", "%252E", "\\u002e"]) {
      expect(redactOwnerResult(`a=name${dot}${mac}&b`), dot).toBe("a=[removed]&b")
      expect(redactOwnerResult(`a=${button.replaceAll(".", dot)}&b`), dot).toBe("a=[removed]&b")
    }
    expect(redactOwnerResult(`one\nname.${mac}\ttab.${mac}`)).toBe("one\n[removed]\t[removed]")
    const nested = { text: JSON.stringify({ a: `x\nname.${mac}`, b: `\u001bname.${mac}` }) }
    expect(JSON.parse(redactOwnerResult(nested).text)).toEqual({ a: "x\n[removed]", b: "\u001b[removed]" })
  })

  it("also removes what follows the dot after a run without its whole signature", () => {
    for (const value of [link, session, button]) {
      const dot = value.lastIndexOf(".")
      for (const dotted of [".", "%2E", "%252E", "\\u002e"]) {
        for (const digits of [1, 40, 63]) {
          const cut = `${value.slice(0, dot)}${dotted}${value.slice(dot + 1, dot + 1 + digits)}`
          expect(redactOwnerResult(`see ${cut} end`), `${dotted}${digits}`).toBe("see [removed] end")
        }
      }
    }
  })

  it("never takes the first letter of a value that follows directly", () => {
    for (const before of [`${PREFIX}abc.`, `${PREFIX}abc.${"a1".repeat(20)}`, `name.${"a".repeat(63)}`, `${PREFIX}abc.${"a".repeat(63)}`]) {
      const out = redactOwnerResult(`${before}${link.slice(0, 40)} end`)
      expect(out, before).not.toContain(link.slice(1, 40))
      expect(out, before).toMatch(/ end$/)
    }
  })

  it("takes the backslashes of an escaped dot only, and leaves a result that still parses", () => {
    const mac = "a1".repeat(32)
    // Literal backslashes before `u002e` in the string, then those that stay.
    const stays: Array<[number, number]> = [[1, 0], [2, 0], [3, 2], [4, 2], [5, 4], [6, 4], [7, 6], [8, 6], [9, 8]]
    for (const [count, left] of stays) {
      const text = `x ${"\\".repeat(count)}u002e${mac} y`
      expect(redactOwnerResult({ text }).text, `${count}`).toBe(`x ${"\\".repeat(left)}[removed] y`)
    }
  })

  it("keeps every literal backslash before a value, and never a letter of the value", () => {
    for (const value of [link, button]) {
      for (let count = 0; count <= 5; count++) {
        const before = "\\".repeat(count)
        expect(redactOwnerResult(`x ${before}${value} y`), `${count}`).toBe(`x ${before}[removed] y`)
      }
      expect(redactOwnerResult(`x \\\n${value}`)).toBe("x \\\n[removed]")
    }
  })

  it("finds `obv1.` with the longest spelling of the dot, whole or cut", () => {
    const [, payload, mac] = button.split(".")
    for (const dot of ["%25252E", "%25252e", "\\\\u002e"]) {
      expect(redactOwnerResult(`a=obv1${dot}${payload}${dot}${mac}&b`), dot).toBe("a=[removed]&b")
      expect(redactOwnerResult(`a=obv1${dot}ey&b`), dot).toBe("a=[removed]&b")
    }
  })

  it("still removes from an answer nested too deep to walk", () => {
    let deep: unknown = link
    for (let level = 0; level < 4000; level++) deep = [deep]
    const out = JSON.stringify(redactOwnerResult(deep))
    expect(out).toContain("[removed]")
    expect(out).not.toContain(PREFIX)
  })

  it("numbers the second of two removed keys", () => {
    expect(redactOwnerResult({ [link]: 1, [session]: 2 })).toEqual({ "[removed]": 1, "[removed] 1": 2 })
  })

  it("keeps both values of two keys that lose their name, and overwrites none", () => {
    const out = redactOwnerResult({ [link]: 1, "[removed]": 2, [session]: 3, "[removed] 1": 4, [button]: 5 })
    expect(Object.values(out)).toEqual([1, 2, 3, 4, 5])
    expect(Object.keys(out).every(k => k.startsWith("[removed]"))).toBe(true)
  })

  it("finds the start in the middle of a run, and `obv1.` in front of the longest dot", () => {
    expect(redactOwnerResult(`see abc_${link.slice(0, 30)} end`)).toBe("see [removed] end")
    const cut = PREFIX.slice(0, 6)
    expect(redactOwnerResult(`see obv1\\\\u002e${cut} end`)).toBe("see [removed] end")
  })

  it("gives back the very answer when there is nothing to remove", () => {
    const result = { content: [{ type: "text", text: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln and obv1 alone" }] }
    expect(redactOwnerResult(result)).toBe(result)
    expect(redactOwnerResult(undefined)).toBeUndefined()
  })

  it("stays fast on 2 MB of hostile text", () => {
    const texts = [`.${"a".repeat(63)} `.repeat(30_000), "\\".repeat(1_000_000), "word.".repeat(400_000), "eyJ2IjoxLCJ".repeat(190_000), "obv1.".repeat(420_000), "eyJ2IjoxLC".repeat(210_000), `${PREFIX}.${"a".repeat(2_000_000)}`, "obv1.eyJ2IjoxLC.".repeat(130_000)]
    const from = performance.now()
    for (const text of texts) redactOwnerResult({ text })
    expect(performance.now() - from).toBeLessThan(3_000)
  })
})
