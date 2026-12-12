import { test } from "node:test"
import assert from "node:assert/strict"
import { docsMentions, hasStatusHeader, relativeLinks } from "./check-docs-paths.mjs"

test("relativeLinks keeps relative targets only, without anchors", () => {
  const md = "[a](./a.md#x) [b](https://x.io/b.md) [c](#top) [d](../d.md \"t\") [e](mailto:a@b.c)"
  assert.deepEqual(relativeLinks(md), ["./a.md", "../d.md"])
})

test("relativeLinks ignores links inside code fences", () => {
  assert.deepEqual(relativeLinks("```\n[a](gone.md)\n```\n[b](b.md)"), ["b.md"])
})

test("docsMentions finds concrete docs paths only", () => {
  assert.deepEqual(docsMentions("see `docs/reference/x.md`, and docs/*.md, docs/cli/y.md."), [
    "docs/reference/x.md",
    "docs/cli/y.md",
  ])
})

test("hasStatusHeader needs both a status and a date", () => {
  assert.equal(hasStatusHeader("# T\n\nStatus: draft\nDate: 2026-01-02\n"), true)
  assert.equal(hasStatusHeader("# T\n\n> Status: draft\n\nDate: 2026-01-02\n"), true)
  assert.equal(hasStatusHeader("# T\n\nStatus: draft\n"), false)
  assert.equal(hasStatusHeader("# T\n\nDate: 2026-01-02\n"), false)
})
