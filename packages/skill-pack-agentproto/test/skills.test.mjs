import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import { applyKnownStale, readCliVerbs, readSkills, runChecks } from "./checks.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const pkg = join(here, "..")
const require = createRequire(join(pkg, "package.json"))
const json = (p) => JSON.parse(readFileSync(p, "utf8"))

const surface = json(require.resolve("@agentproto/runtime/tool-surface.json"))
const docs = await import(pathToFileURL(require.resolve("@agentproto/runtime/tool-docs")).href)

const failures = runChecks({
  skills: readSkills(join(pkg, "src", "skills")),
  manifestSkills: json(join(pkg, "manifest.json")).skills,
  tools: surface.tools,
  families: docs.TOOL_FAMILY_DOCS,
  verbs: readCliVerbs(join(pkg, "..", "cli", "src", "cli.ts")),
  cliVerbs: json(join(pkg, "cli-verbs.json")),
  renamed: json(join(here, "renamed-tools.json")),
})
const { fresh, stale } = applyKnownStale(failures, json(join(here, "known-stale.json")))

describe("skills: test B (sources only)", () => {
  it("has no failure outside test/known-stale.json", () => {
    expect(fresh).toEqual([])
  })

  it("has no waiting-list entry that matches nothing (the list may only shrink)", () => {
    expect(stale).toEqual([])
  })
})
