import { describe, expect, it } from "vitest"
import { parseSimpleYaml } from "../discovery/yaml.js"

describe("parseSimpleYaml", () => {
  it("reads nested mappings, scalars, booleans and numbers", () => {
    const doc = parseSimpleYaml(`
model: fixture-model
enabled: true
timeout: 30
ratio: 1.5
empty: null
extensions:
  demo:
    type: stdio
    cmd: npx
    args:
      - "-y"
      - demo-mcp
    env:
      TOKEN: "fixture-token"
      MODE: 'literal # not a comment'
`)
    expect(doc).toEqual({
      model: "fixture-model",
      enabled: true,
      timeout: 30,
      ratio: 1.5,
      empty: null,
      extensions: {
        demo: {
          type: "stdio",
          cmd: "npx",
          args: ["-y", "demo-mcp"],
          env: { TOKEN: "fixture-token", MODE: "literal # not a comment" },
        },
      },
    })
  })

  it("handles comments, quoted escapes and colons in values", () => {
    const doc = parseSimpleYaml(`
# full-line comment
url: https://fixture.invalid/x?y=1 # trailing comment
quoted: "say \\"hi\\" # still value" # outside comment
single: 'it''s fine'
hash: value#not-comment
hashes: value # comment
`)
    expect(doc).toEqual({
      url: "https://fixture.invalid/x?y=1",
      quoted: 'say "hi" # still value',
      single: "it's fine",
      hash: "value#not-comment",
      hashes: "value",
    })
  })

  it("reads literal and folded block scalars with chomping", () => {
    const doc = parseSimpleYaml(`
literal: |
  line one
  line two
literalStrip: |-
  no trailing newline
literalKeep: |+
  kept

folded: >
  one
  two

  three
foldedStrip: >-
  a
  b
`)
    expect(doc).toEqual({
      literal: "line one\nline two\n",
      literalStrip: "no trailing newline",
      literalKeep: "kept\n\n",
      folded: "one two\nthree\n",
      foldedStrip: "a b",
    })
  })

  it("preserves block scalar indentation and content that looks like comments", () => {
    const doc = parseSimpleYaml(`
script: |
  # not a comment
  if true:
    echo "ok"
next: value
`)
    expect(doc).toEqual({
      script: '# not a comment\nif true:\n  echo "ok"\n',
      next: "value",
    })
  })

  it.each([
    ["missing colon", "extensions:\n  demo\n"],
    ["bad indentation", "extensions:\n    demo: x\n  other: y\n"],
    ["unterminated quote", 'token: "fixture-secret\n'],
    ["invalid double-quoted escape", 'token: "fixture-\\q-secret"\n'],
    ["unexpected list indentation", "args:\n  - one\n    - two\n"],
  ])("rejects malformed YAML (%s) without exposing values", (_label, text) => {
    expect(() => parseSimpleYaml(text)).toThrow(/YAML parse error \(line \d+\)/)
    try {
      parseSimpleYaml(text)
    } catch (err) {
      expect((err as Error).message).not.toContain("fixture-secret")
      expect((err as Error).message).not.toContain("secret")
    }
  })

  it("reads inline JSON flow arrays and objects, including empty ones", () => {
    const doc = parseSimpleYaml(`
args: ["-y", "x"]
emptyArgs: []
headers: {"X-Test": "1"}
emptyHeaders: {}
`)
    expect(doc).toEqual({
      args: ["-y", "x"],
      emptyArgs: [],
      headers: { "X-Test": "1" },
      emptyHeaders: {},
    })
  })

  it("returns an empty object for empty or comment-only input", () => {
    expect(parseSimpleYaml("")).toEqual({})
    expect(parseSimpleYaml("# just a comment\n\n")).toEqual({})
  })
})
