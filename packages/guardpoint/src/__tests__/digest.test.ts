import { describe, expect, it } from "vitest"
import { rulesDigest } from "../digest.js"

const enc = (text: string): Uint8Array => new TextEncoder().encode(text)

const FILES = [
  {
    path: "manifest.yaml",
    bytes: enc("id: demo\nversion: 1.0.0\nrules:\n  - ./rules/one.yaml\ndigest: ignored\n"),
  },
  {
    path: "patterns/foo.txt",
    bytes: enc("alpha\nbeta\n"),
  },
  {
    path: "rules/one.yaml",
    bytes: enc("id: one\nversion: 1.0.0\nfamily: structural\n"),
  },
]

const EXPECTED = "e51ee4b20b3b25285730be5dbfe4a01d7e06a2b66a6e58ad9fa55035c369862a"

describe("rulesDigest", () => {
  it("matches the fixed digest vector", () => {
    expect(rulesDigest(FILES)).toBe(EXPECTED)
  })

  it("is independent of input order", () => {
    expect(rulesDigest([...FILES].reverse())).toBe(EXPECTED)
  })

  it("changes when one pattern byte changes", () => {
    const changed = FILES.map(file =>
      file.path === "patterns/foo.txt" ? { ...file, bytes: enc("alpha\nbetA\n") } : file,
    )
    expect(rulesDigest(changed)).not.toBe(EXPECTED)
  })

  it("ignores the manifest digest line", () => {
    const changed = FILES.map(file =>
      file.path === "manifest.yaml"
        ? {
            ...file,
            bytes: enc("id: demo\nversion: 1.0.0\nrules:\n  - ./rules/one.yaml\ndigest: different\n"),
          }
        : file,
    )
    expect(rulesDigest(changed)).toBe(EXPECTED)
  })
})
