/**
 * Test B of the generated-skills checks: the hand-written skills stay true to
 * the real tool surface and CLI verbs.
 *
 * Pure functions over plain data (skill sources, tool surface, family docs,
 * CLI verbs): the test files feed them the real inputs, or a synthetic skill
 * directory to prove a check goes red. Reads sources only, never the output of
 * the pack build.
 *
 * Every failure is `{ check, file, detail }`; `key()` makes it comparable with
 * the waiting list `known-stale.json`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"

export const PACKAGE_FILE = "(package)"
const FAMILY_MARKER = /^[ \t]*<!-- tools:([A-Za-z0-9_-]+) -->[ \t]*$/gm
const GEN_MARKER = /^[ \t]*<!-- gen:([A-Za-z0-9_-]+) -->[ \t]*$/gm
const GEN_NAMES = new Set(["tool-count", "skills-table"])
const SHELL_LANGS = new Set(["sh", "bash", "shell", "zsh", "console", "terminal"])
const FENCE = /^([ \t]*)(`{3,}|~{3,})[ \t]*([^\s`]*)[^\n]*\n([\s\S]*?)^\1?\2[ \t]*$/gm

export const key = (f) => `${f.check}|${f.file}|${f.detail}`

/** Every `.md` file of a skills directory: `[{ skill, file (relative), text }]`. */
export function readSkills(skillsDir) {
  const out = []
  const walk = (dir, skill) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) walk(p, skill ?? name)
      else if (name.endsWith(".md")) {
        out.push({ skill: skill ?? "", file: relative(skillsDir, p), text: readFileSync(p, "utf8") })
      }
    }
  }
  for (const name of readdirSync(skillsDir).sort()) {
    const p = join(skillsDir, name)
    if (statSync(p).isDirectory()) walk(p, name)
  }
  return out
}

export function frontmatterName(text) {
  const fm = /^---\n([\s\S]*?)\n---/.exec(text)
  if (!fm) return null
  const line = fm[1].split("\n").find((l) => l.startsWith("name:"))
  if (!line) return null
  return line.slice(5).trim().replace(/^["']|["']$/g, "")
}

function hasDescription(text) {
  const fm = /^---\n([\s\S]*?)\n---/.exec(text)
  if (!fm) return false
  const lines = fm[1].split("\n")
  const at = lines.findIndex((l) => l.startsWith("description:"))
  if (at === -1) return false
  const raw = lines[at].slice(12).trim()
  if (raw !== "" && !/^[>|][+-]?$/.test(raw)) return true
  return lines.slice(at + 1).some((l) => /^\s+\S/.test(l))
}

export function fencedBlocks(text) {
  const blocks = []
  FENCE.lastIndex = 0
  let m
  while ((m = FENCE.exec(text))) {
    blocks.push({ lang: m[3].toLowerCase(), body: m[4], line: text.slice(0, m.index).split("\n").length + 1 })
  }
  return blocks
}

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v)
const deepEqual = (a, b) => JSON.stringify(sortDeep(a)) === JSON.stringify(sortDeep(b))
function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep)
  if (isObj(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])]))
  return v
}

/** A field with no structure at all in the surface (only a description). */
const isOpaque = (node) => isObj(node) && Object.keys(node).every((k) => k === "description")

function typeOk(value, type) {
  switch (type) {
    case "string": return typeof value === "string"
    case "number": return typeof value === "number"
    case "integer": return Number.isInteger(value)
    case "boolean": return typeof value === "boolean"
    case "array": return Array.isArray(value)
    case "object": return isObj(value)
    case "null": return value === null
    default: return true
  }
}

/**
 * Validate one value against a JSON-schema node of the surface. Returns
 * `[{ kind, path, text }]` (kind: unknown-key | required | enum | type |
 * deprecated | opaque).
 */
export function validateValue(value, node, path, opaqueExamples) {
  const out = []
  if (!isObj(node)) return out
  if (isOpaque(node)) {
    if (!opaqueExamples.some((ex) => deepEqual(ex, value))) {
      out.push({ kind: "opaque", path, text: "opaque field: value is not one the tool's family doc shows" })
    }
    return out
  }
  if (Array.isArray(node.anyOf)) {
    const branches = node.anyOf.map((b) => validateValue(value, b, path, opaqueExamples))
    if (branches.every((b) => b.length > 0)) {
      out.push(...(branches.find((b) => b.every((e) => e.kind !== "type")) ?? branches[0]))
    }
    return out
  }
  if (node.enum && !node.enum.includes(value)) {
    out.push({ kind: "enum", path, text: `value ${JSON.stringify(value)} not in [${node.enum.join(", ")}]` })
    return out
  }
  if (node.type && !typeOk(value, node.type)) {
    out.push({ kind: "type", path, text: `expected ${node.type}` })
    return out
  }
  if (isObj(value) && isObj(node.properties)) {
    for (const req of node.required ?? []) {
      if (!(req in value)) out.push({ kind: "required", path: join_(path, req), text: "required field missing" })
    }
    for (const [k, v] of Object.entries(value)) {
      const child = node.properties[k]
      const at = join_(path, k)
      if (!child) {
        out.push({ kind: "unknown-key", path: at, text: "unknown field" })
        continue
      }
      if (/deprecated/i.test(String(child.description ?? ""))) {
        out.push({ kind: "deprecated", path: at, text: "deprecated field" })
      }
      out.push(...validateValue(v, child, at, opaqueExamples))
    }
  } else if (Array.isArray(value) && isObj(node.items)) {
    value.forEach((item, i) => out.push(...validateValue(item, node.items, `${path}[${i}]`, opaqueExamples)))
  }
  return out
}
const join_ = (path, k) => (path ? `${path}.${k}` : k)

/** Values of `field` in every example of `tool` in the family docs. */
function docValues(families, tool) {
  const out = new Map()
  for (const fam of families) {
    for (const ex of fam.tools?.[tool]?.examples ?? []) {
      for (const [k, v] of Object.entries(ex.args ?? {})) {
        if (!out.has(k)) out.set(k, [])
        out.get(k).push(v)
      }
    }
  }
  return out
}

const NAME_KEYS = ["name", "toolName", "tool_name", "method", "function"]

/**
 * Run the nine checks.
 *
 * @param {object} input
 * @param {{skill:string,file:string,text:string}[]} input.skills
 * @param {string[]} input.manifestSkills   names listed in manifest.json
 * @param {{name:string,inputSchema:object}[]} input.tools   tool-surface.json `tools`
 * @param {object[]} input.families   TOOL_FAMILY_DOCS
 * @param {string[]} input.verbs   VERBS of the CLI
 * @param {{journeyFamilies:string[],verbs:Record<string,{skill?:string,exception?:string}>}} input.cliVerbs
 * @param {Record<string,string>|string[]} input.renamed   old tool name -> current name
 * @returns {{check:number,file:string,detail:string}[]}
 */
export function runChecks({ skills, manifestSkills, tools, families, verbs, cliVerbs, renamed }) {
  const failures = []
  const fail = (check, file, detail) => failures.push({ check, file, detail })
  const toolByName = new Map(tools.map((t) => [t.name, t]))
  const familyNames = new Set(families.map((f) => f.family))
  const renamedNames = new Set(Array.isArray(renamed) ? renamed : Object.keys(renamed))
  const verbSet = new Set(verbs)
  const skillNames = new Set(skills.map((s) => s.skill))

  // 1. frontmatter, manifest.
  for (const s of skills.filter((x) => x.file === `${x.skill}/SKILL.md`)) {
    const name = frontmatterName(s.text)
    if (name === null) fail(1, s.file, "no frontmatter name")
    else if (name !== s.skill) fail(1, s.file, `name "${name}" differs from folder "${s.skill}"`)
    if (!hasDescription(s.text)) fail(1, s.file, "no description in the frontmatter")
  }
  for (const n of manifestSkills) {
    if (!skills.some((s) => s.file === `${n}/SKILL.md`)) fail(1, "manifest.json", `lists "${n}" which has no folder`)
  }

  // 2 and 3. markers and claims.
  const claims = new Map()
  for (const s of skills) {
    for (const m of s.text.matchAll(FAMILY_MARKER)) {
      if (!familyNames.has(m[1])) fail(2, s.file, `marker names unknown family "${m[1]}"`)
      else if (claims.has(m[1]) && claims.get(m[1]) !== s.skill) {
        fail(2, PACKAGE_FILE, `family "${m[1]}" claimed by both "${claims.get(m[1])}" and "${s.skill}"`)
      } else claims.set(m[1], s.skill)
    }
    for (const m of s.text.matchAll(GEN_MARKER)) {
      if (!GEN_NAMES.has(m[1])) fail(2, s.file, `unknown generated marker "gen:${m[1]}"`)
    }
  }
  for (const fam of cliVerbs.journeyFamilies ?? []) {
    if (!familyNames.has(fam)) fail(3, "cli-verbs.json", `journey family "${fam}" has no family doc`)
    else if (!claims.has(fam)) fail(3, "cli-verbs.json", `journey family "${fam}" is claimed by no skill`)
  }

  // 4 to 8, per file.
  const toolPositionRe = /\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)[ \t]*\(/g
  for (const s of skills) {
    for (const block of fencedBlocks(s.text)) {
      if (SHELL_LANGS.has(block.lang)) {
        for (const m of block.body.matchAll(/(?:^|[;&|(]|\$\s)\s*(?:\$\s+)?agentproto[ \t]+([^\s]+)/gm)) {
          const word = m[1]
          if (!/^[a-z][a-z0-9-]*$/.test(word)) continue
          if (!verbSet.has(word)) fail(8, s.file, `\`agentproto ${word}\` is not a CLI verb`)
        }
        continue
      }
      if (block.lang === "json" || block.lang === "jsonc" || /^\s*\{[\s\S]*\}\s*$/.test(block.body)) {
        let parsed
        try {
          parsed = JSON.parse(block.body)
        } catch {
          if (/"tool"\s*:/.test(block.body)) fail(4, s.file, `block with a "tool" key is not valid JSON: ${snippet(block.body)}`)
          parsed = undefined
        }
        if (isObj(parsed)) {
          if ("tool" in parsed) checkCall(s, parsed)
          else {
            const named = NAME_KEYS.map((k) => parsed[k]).find((v) => typeof v === "string" && (toolByName.has(v) || renamedNames.has(v)))
            if (named) fail(4, s.file, `bare JSON names tool "${named}" instead of {"tool","args"}`)
          }
        }
      }
      for (const m of block.body.matchAll(toolPositionRe)) {
        const name = m[1]
        if (toolByName.has(name) || renamedNames.has(name) || /\(\s*\{/.test(block.body.slice(m.index + m[0].length - 1, m.index + m[0].length + 4))) {
          fail(4, s.file, `"${name}(...)" call form; use {"tool": "${name}", "args": {...}}`)
          if (!toolByName.has(name)) fail(7, s.file, `"${name}" in tool position is not a tool`)
        }
      }
    }
    // 7. renamed tool names between backticks.
    for (const m of s.text.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)) {
      if (renamedNames.has(m[1]) && !toolByName.has(m[1])) {
        const to = Array.isArray(renamed) ? "" : ` (now \`${renamed[m[1]]}\`)`
        fail(7, s.file, `\`${m[1]}\` is a renamed tool${to}`)
      }
    }
  }

  function checkCall(s, call) {
    const extra = Object.keys(call).filter((k) => k !== "tool" && k !== "args")
    if (extra.length) fail(4, s.file, `call to "${call.tool}" has keys besides tool/args: ${extra.join(", ")}`)
    if (typeof call.tool !== "string") return void fail(4, s.file, `"tool" is not a string`)
    const tool = toolByName.get(call.tool)
    if (!tool) return void fail(7, s.file, `"${call.tool}" is not a tool`)
    const args = call.args ?? {}
    if (!isObj(args)) return void fail(5, s.file, `${call.tool}: args is not an object`)
    const values = docValues(families, call.tool)
    // Opaque values are validated per field: look up the doc examples of that field.
    for (const e of validateWithDocs(args, tool.inputSchema, values)) {
      fail(e.kind === "opaque" ? 6 : 5, s.file, `${call.tool}: ${e.path || "(args)"}: ${e.text}`)
    }
  }

  function validateWithDocs(args, schema, values) {
    const out = []
    const props = schema.properties ?? {}
    for (const req of schema.required ?? []) if (!(req in args)) out.push({ kind: "required", path: req, text: "required field missing" })
    for (const [k, v] of Object.entries(args)) {
      const node = props[k]
      if (!node) {
        out.push({ kind: "unknown-key", path: k, text: "unknown field" })
        continue
      }
      if (/deprecated/i.test(String(node.description ?? ""))) out.push({ kind: "deprecated", path: k, text: "deprecated field" })
      out.push(...validateValue(v, node, k, values.get(k) ?? []))
    }
    return out
  }

  // 8 (inline form is not checked), 9.
  const covered = new Set(families.flatMap((f) => (f.cliCommands ?? []).map((c) => c.verb)))
  for (const [verb, entry] of Object.entries(cliVerbs.verbs ?? {})) {
    if (!verbSet.has(verb)) fail(9, "cli-verbs.json", `"${verb}" is not a CLI verb`)
    if (covered.has(verb)) fail(9, "cli-verbs.json", `"${verb}" is covered by a family doc; remove it here`)
    if (entry.skill !== undefined) {
      if (!skillNames.has(entry.skill)) fail(9, "cli-verbs.json", `"${verb}" maps to skill "${entry.skill}" which does not exist`)
      else if (!skills.some((s) => s.skill === entry.skill && new RegExp(`agentproto ${verb}(?![a-z0-9-])`).test(s.text))) {
        fail(9, "cli-verbs.json", `skill "${entry.skill}" never mentions \`agentproto ${verb}\``)
      }
    } else if (!entry.exception || !String(entry.exception).trim()) {
      fail(9, "cli-verbs.json", `"${verb}" has neither a skill nor an exception reason`)
    }
  }
  for (const verb of verbs) {
    if (!covered.has(verb) && !(verb in (cliVerbs.verbs ?? {}))) {
      fail(9, "cli-verbs.json", `verb "${verb}" is covered by no family doc and not listed here`)
    }
  }
  return failures
}

const snippet = (s) => s.trim().replace(/\s+/g, " ").slice(0, 60)

/** CLI verbs: the `VERBS` set of packages/cli/src/cli.ts, read as text (the CLI is not imported). */
export function readCliVerbs(cliSourcePath) {
  const src = readFileSync(cliSourcePath, "utf8")
  const body = /const VERBS = new Set\(\[([\s\S]*?)\]\)/.exec(src)?.[1] ?? ""
  return [...body.matchAll(/"([a-z][a-z0-9-]*)"/g)].map((m) => m[1])
}

/**
 * Split failures into new ones (not waiting-listed) and stale waiting-list
 * entries (matching nothing). Waiting list shape:
 * `{ "<file>": { "<check>": ["<detail>", ...] } }`.
 */
export function applyKnownStale(failures, knownStale) {
  const known = new Set()
  for (const [file, byCheck] of Object.entries(knownStale)) {
    for (const [check, details] of Object.entries(byCheck)) {
      for (const detail of details) known.add(`${check}|${file}|${detail}`)
    }
  }
  const seen = new Set(failures.map(key))
  return {
    fresh: [...new Set(failures.map(key))].filter((k) => !known.has(k)),
    stale: [...known].filter((k) => !seen.has(k)),
  }
}
