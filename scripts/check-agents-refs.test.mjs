import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkText } from "./check-agents-refs.mjs"

const root = mkdtempSync(join(tmpdir(), "agents-refs-"))
mkdirSync(join(root, "packages/x/src"), { recursive: true })
writeFileSync(join(root, "packages/x/src/a.ts"), "export function realSymbol() {}\n")

test("accepts an existing path and symbol", () => {
  assert.deepEqual(checkText("see `packages/x/src/a.ts#realSymbol`", root), [])
  assert.deepEqual(checkText("see `packages/x/src/a.ts`", root), [])
})

test("rejects line-number references", () => {
  assert.equal(checkText("see `packages/x/src/a.ts:1`", root).length, 1)
  assert.equal(checkText("see `packages/x/src/a.ts:1-9`", root).length, 1)
})

test("rejects a missing path and a missing symbol", () => {
  assert.equal(checkText("`packages/x/src/gone.ts`", root).length, 1)
  assert.equal(checkText("`packages/x/src/a.ts#nope`", root).length, 1)
})

test("ignores globs, directories and non-repo tokens", () => {
  assert.deepEqual(checkText("`scripts/agentflow/**` `packages/` `foo/bar.ts:3`", root), [])
})

test("skips the turbo-managed block", () => {
  const t = "<!-- BEGIN:turborepo-agent-rules -->\n`docs/README.md`\n<!-- END:turborepo-agent-rules -->"
  assert.deepEqual(checkText(t, root), [])
})
