import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  STAMP_ONLY_PATTERN,
  changedGeneratedFiles,
  isStampOnlyChange,
  stampOnlyFiles,
} from "./timestamp-churn.mjs"

/**
 * A throwaway repo, so these cases exercise the real `git diff -I` semantics
 * instead of a regex the code could pass while git disagrees.
 */
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-churn-"))
  const git = (...args) =>
    execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=test", ...args], {
      cwd: dir,
      encoding: "utf8",
    })
  git("init", "-q")
  const write = (rel, content) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
    fs.writeFileSync(path.join(dir, rel), content)
  }
  return { dir, git, write }
}

const ZDR_BASE = `// generated
export const ZDR_HOSTS = [
  { host: "host-a", retention: "zero" },
  { host: "host-b", retention: "zero" },
]
export const ZDR_FETCHED_AT = "2027-01-01"
`

test("a date-only zero-retention bump is not drift", () => {
  const { dir, git, write } = repo()
  write("packages/model-catalog/src/data-policy/zdr.generated.ts", ZDR_BASE)
  git("add", "-A")
  git("commit", "-qm", "base")

  write(
    "packages/model-catalog/src/data-policy/zdr.generated.ts",
    ZDR_BASE.replace('ZDR_FETCHED_AT = "2027-01-01"', 'ZDR_FETCHED_AT = "2027-01-02"').replace(
      "// generated",
      "// generated\n * Read on 2027-01-02. The list moves weekly.",
    ),
  )

  assert.deepEqual(changedGeneratedFiles(dir), [
    "packages/model-catalog/src/data-policy/zdr.generated.ts",
  ])
  assert.equal(isStampOnlyChange("packages/model-catalog/src/data-policy/zdr.generated.ts", dir), true)
  assert.deepEqual(stampOnlyFiles(dir), ["packages/model-catalog/src/data-policy/zdr.generated.ts"])
})

test("a real row change in the same file is drift, stamps or not", () => {
  const { dir, git, write } = repo()
  write("packages/model-catalog/src/data-policy/zdr.generated.ts", ZDR_BASE)
  git("add", "-A")
  git("commit", "-qm", "base")

  write(
    "packages/model-catalog/src/data-policy/zdr.generated.ts",
    ZDR_BASE.replace('{ host: "host-b", retention: "zero" }', '{ host: "host-c", retention: "zero" }')
      .replace('ZDR_FETCHED_AT = "2027-01-01"', 'ZDR_FETCHED_AT = "2027-01-02"'),
  )

  assert.equal(isStampOnlyChange("packages/model-catalog/src/data-policy/zdr.generated.ts", dir), false)
  assert.deepEqual(stampOnlyFiles(dir), [])
})

test("a synced-timestamp-only header is still ignored", () => {
  const { dir, git, write } = repo()
  const base = "// AUTO-GENERATED. synced 2027-01-01T06:00:00.000Z\nexport const A = 1\n"
  write("packages/model-catalog/src/llm/prices.generated.ts", base)
  git("add", "-A")
  git("commit", "-qm", "base")

  write(
    "packages/model-catalog/src/llm/prices.generated.ts",
    base.replace("2027-01-01T06:00:00.000Z", "2027-01-02T06:00:00.000Z"),
  )

  assert.equal(isStampOnlyChange("packages/model-catalog/src/llm/prices.generated.ts", dir), true)
})

test("files that are not generated are never restored, even if they only changed a date", () => {
  const { dir, git, write } = repo()
  write("packages/model-catalog/src/data-policy/zdr.generated.ts", ZDR_BASE)
  write("packages/model-catalog/src/data-policy/notes.md", "Read on 2027-01-01")
  git("add", "-A")
  git("commit", "-qm", "base")

  write("packages/model-catalog/src/data-policy/notes.md", "Read on 2027-01-02")

  // The glob is the safety rail: a hand-written note that mentions a date must
  // still be a reviewable change.
  assert.deepEqual(changedGeneratedFiles(dir), [])
})

test("the ignore pattern covers every stamp this repo writes", () => {
  for (const line of [
    "// AUTO-GENERATED. synced 2027-01-02T03:04:05.678Z",
    " * Read on 2027-01-02. The list moves weekly.",
    'export const ZDR_FETCHED_AT = "2027-01-02"',
  ]) {
    assert.match(line, new RegExp(STAMP_ONLY_PATTERN))
  }
  assert.doesNotMatch('export const ZDR_HOSTS = ["host-a"]', new RegExp(STAMP_ONLY_PATTERN))
})
