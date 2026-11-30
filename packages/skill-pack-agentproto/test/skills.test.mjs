import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { readCliVerbs, readSkills, runChecks } from "./checks.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const pkg = join(here, "..")
const require = createRequire(join(pkg, "package.json"))
const json = (p) => JSON.parse(readFileSync(p, "utf8"))

const surface = json(require.resolve("@agentproto/runtime/tool-surface.json"))
const docs = await import(pathToFileURL(require.resolve("@agentproto/runtime/tool-docs")).href)

const tool = await import(pathToFileURL(require.resolve("@agentproto/runtime/tool-surface")).href)

describe("skills: test B (sources only)", () => {
  let handle
  let failures
  beforeAll(async () => {
    handle = await tool.bootToolSurface()
    failures = await runChecks({
      validate: (name, args) => handle.validate(name, args),
      skills: readSkills(join(pkg, "src", "skills")),
      manifestSkills: json(join(pkg, "manifest.json")).skills,
      tools: surface.tools,
      families: docs.TOOL_FAMILY_DOCS,
      verbs: readCliVerbs(join(pkg, "..", "cli", "src", "cli.ts")),
      cliVerbs: json(join(pkg, "cli-verbs.json")),
      renamed: json(join(here, "renamed-tools.json")),
    })
  }, 120_000)
  afterAll(() => handle?.close())

  it("has no failure", () => {
    expect(failures.map((f) => `${f.check}|${f.file}|${f.detail}`)).toEqual([])
  })
})
