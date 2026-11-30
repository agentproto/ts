/**
 * Test A of the generated-skills checks: the hand-written tool family docs
 * stay true to the real tool surface.
 *
 * Complements `tool-profiles.test.ts` (which sorts tools by profile) by
 * checking the docs: partition, real zod validation of every example,
 * silently stripped keys, deprecated fields, CLI verbs and length bounds.
 */
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DAEMON_TOOL_NAMES } from "../daemon-tool-names.generated.js"
import { bootToolSurface, type ToolSurfaceHandle } from "../tool-surface.js"
import { LEGACY_UNDOCUMENTED_TOOLS, TOOL_FAMILY_DOCS } from "../tool-docs/index.js"
import type { ToolFamilyDoc } from "../tool-docs/types.js"

const here = dirname(fileURLToPath(import.meta.url))

/**
 * Source of truth for the CLI verbs: the `VERBS` set in packages/cli/src/cli.ts,
 * read as text. The CLI is not imported (the runtime must not depend on it).
 */
function readCliVerbs(): Set<string> {
  const src = readFileSync(resolve(here, "../../../cli/src/cli.ts"), "utf8")
  const body = /const VERBS = new Set\(\[([\s\S]*?)\]\)/.exec(src)?.[1] ?? ""
  return new Set([...body.matchAll(/"([a-z][a-z0-9-]*)"/g)].map(m => m[1]!))
}

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)

/** Key paths of `args` missing from `parsed` (zod strips unknown keys without an error). */
function missingKeys(args: unknown, parsed: unknown, path = ""): string[] {
  if (Array.isArray(args)) {
    return args.flatMap((item, i) =>
      missingKeys(item, Array.isArray(parsed) ? parsed[i] : undefined, `${path}[${i}]`),
    )
  }
  if (!isObj(args)) return []
  const out: string[] = []
  for (const [key, value] of Object.entries(args)) {
    const at = path ? `${path}.${key}` : key
    if (!isObj(parsed) || !(key in parsed)) out.push(at)
    else out.push(...missingKeys(value, parsed[key], at))
  }
  return out
}

/** Used fields (at any depth the JSON schema describes) whose description says "deprecated". */
function deprecatedFields(args: unknown, schema: unknown, path = ""): string[] {
  if (!isObj(schema)) return []
  if (Array.isArray(args)) {
    const items = isObj(schema.items) ? schema.items : undefined
    return args.flatMap((a, i) => deprecatedFields(a, items, `${path}[${i}]`))
  }
  if (!isObj(args)) return []
  const props = isObj(schema.properties) ? schema.properties : {}
  const out: string[] = []
  for (const [key, value] of Object.entries(args)) {
    const node = props[key]
    if (!isObj(node)) continue
    const at = path ? `${path}.${key}` : key
    if (/deprecated/i.test(String(node.description ?? ""))) out.push(at)
    out.push(...deprecatedFields(value, node, at))
  }
  return out
}

describe("tool docs: partition", () => {
  const documented = TOOL_FAMILY_DOCS.flatMap(d => Object.keys(d.tools))
  const legacy = [...LEGACY_UNDOCUMENTED_TOOLS]
  const known = new Set<string>(DAEMON_TOOL_NAMES)

  it("lists no unknown tool name", () => {
    expect([...documented, ...legacy].filter(n => !known.has(n))).toEqual([])
  })

  it("never documents a tool twice or lists it twice", () => {
    expect(documented.filter((n, i) => documented.indexOf(n) !== i)).toEqual([])
    expect(legacy.filter((n, i) => legacy.indexOf(n) !== i)).toEqual([])
  })

  it("puts every daemon tool in exactly one place (doc xor legacy)", () => {
    const inDoc = new Set(documented)
    const inLegacy = new Set(legacy)
    expect(DAEMON_TOOL_NAMES.filter(n => inDoc.has(n) && inLegacy.has(n)), "in both").toEqual([])
    expect(DAEMON_TOOL_NAMES.filter(n => !inDoc.has(n) && !inLegacy.has(n)), "in neither").toEqual([])
  })

  it("keeps the legacy list sorted, one entry per line (the CI guard parses it that way)", () => {
    expect(legacy).toEqual([...legacy].sort())
    const text = readFileSync(resolve(here, "../tool-docs/legacy.ts"), "utf8")
    const lines = text.split("\n").filter(l => /^\s+"[a-z0-9_]+",$/.test(l))
    expect(lines.length).toBe(legacy.length)
  })

  it("declares distinct, non-empty family ids", () => {
    const ids = TOOL_FAMILY_DOCS.map(d => d.family)
    expect(ids.every(Boolean)).toBe(true)
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe("tool docs: structure", () => {
  const verbs = readCliVerbs()

  it("reads the CLI verb list", () => {
    expect(verbs.size).toBeGreaterThan(50)
    expect(verbs.has("sessions")).toBe(true)
  })

  it.each(TOOL_FAMILY_DOCS.map(d => [d.family, d] as const))("%s: bounds and CLI commands", (_f, doc: ToolFamilyDoc) => {
    expect(doc.workflow.length).toBeGreaterThanOrEqual(2)
    expect(doc.workflow.length).toBeLessThanOrEqual(5)
    expect(doc.whenToUse.length).toBeGreaterThanOrEqual(2)
    expect(doc.whenToUse.length).toBeLessThanOrEqual(4)
    for (const [name, tool] of Object.entries(doc.tools)) {
      expect(tool.examples.length, `${name} examples`).toBeGreaterThanOrEqual(1)
      expect((tool.pitfalls ?? []).length, `${name} pitfalls`).toBeLessThanOrEqual(5)
    }
    for (const c of doc.cliCommands) {
      expect(verbs.has(c.verb), `unknown CLI verb "${c.verb}"`).toBe(true)
      expect(c.command.startsWith(`agentproto ${c.verb}`), `command "${c.command}"`).toBe(true)
    }
  })
})

describe("tool docs: examples against the real schemas", () => {
  let surface: ToolSurfaceHandle
  beforeAll(async () => {
    surface = await bootToolSurface()
  }, 120_000)
  afterAll(async () => {
    await surface?.close()
  })

  const cases = TOOL_FAMILY_DOCS.flatMap(d =>
    Object.entries(d.tools).flatMap(([tool, t]) =>
      t.examples.map(ex => ({ name: `${tool}: ${ex.label}`, tool, args: ex.args })),
    ),
  )

  it("has examples to check", () => {
    expect(cases.length).toBeGreaterThan(0)
  })

  it.each(cases.map(c => [c.name, c] as const))("%s", async (_n, c) => {
    const result = await surface.validate(c.tool, c.args)
    if (!result.ok) throw new Error(`example rejected by the real schema: ${result.error}`)
    // 3. a key zod dropped silently is a key the tool ignores.
    expect(missingKeys(c.args, result.value), "keys silently stripped by the schema").toEqual([])
    // 4. no used field described as deprecated.
    const entry = surface.tools.find(t => t.name === c.tool)
    expect(deprecatedFields(c.args, entry?.inputSchema), "deprecated fields used").toEqual([])
  })
})

describe("tool docs: checker helpers", () => {
  it("missingKeys sees a stripped nested key", () => {
    expect(missingKeys({ a: { b: 1, c: 2 } }, { a: { b: 1 } })).toEqual(["a.c"])
    expect(missingKeys({ a: [{ b: 1 }] }, { a: [{}] })).toEqual(["a[0].b"])
    expect(missingKeys({ a: 1 }, { a: 1, extra: 2 })).toEqual([])
  })

  it("deprecatedFields is case-insensitive and finds the word anywhere", () => {
    const schema = { properties: { adapter: { description: "Agent. DEPRECATED, use x." }, ok: { description: "fine" } } }
    expect(deprecatedFields({ adapter: "a", ok: 1 }, schema)).toEqual(["adapter"])
    expect(deprecatedFields({ ok: 1 }, schema)).toEqual([])
  })
})
