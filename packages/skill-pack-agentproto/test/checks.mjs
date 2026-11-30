/**
 * Test B of the generated-skills checks: the hand-written skills stay true to
 * the real tool surface and CLI verbs.
 *
 * Pure functions over plain data (skill sources, tool surface, family docs,
 * CLI verbs): the test files feed them the real inputs, or a synthetic skill
 * directory to prove a check goes red. Reads sources only, never the output of
 * the pack build.
 *
 * Check 5 validates a call against the surface JSON schema (unknown keys,
 * required, enum, deprecated). Check 6 validates it with the REAL zod schema
 * through an injected `validate(tool, args)` (the test passes
 * `bootToolSurface().validate`): a rejection, or a key zod strips silently, is
 * a failure. A field with no structure in the JSON schema (opaque) is left to
 * that validator.
 *
 * Every failure is `{ check, file, detail }`; there is no waiting list: any
 * failure is a red test.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { isDeprecatedDescription, missingKeys } from "@agentproto/runtime/tool-docs"

export const PACKAGE_FILE = "(package)"
const FAMILY_MARKER = /^[ \t]*<!-- tools:([A-Za-z0-9_-]+) -->[ \t]*$/gm
const GEN_MARKER = /^[ \t]*<!-- gen:([A-Za-z0-9_-]+) -->[ \t]*$/gm
const GEN_NAMES = new Set(["tool-count", "skills-table"])
const SHELL_LANGS = new Set(["sh", "bash", "shell", "zsh", "console", "terminal"])
const FENCE = /^([ \t]*)(`{3,}|~{3,})[ \t]*([^\s`]*)[^\n]*\n([\s\S]*?)^\1?\2[ \t]*$/gm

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

/** Resolve a local `$ref` (`#/definitions/x`, `#/$defs/x`, any JSON pointer) against the root schema. */
function resolveRef(ref, root) {
  if (typeof ref !== "string" || !ref.startsWith("#")) return undefined
  let node = root
  for (const part of ref.slice(1).split("/").filter(Boolean)) {
    if (!isObj(node) && !Array.isArray(node)) return undefined
    node = node[decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~")]
  }
  return isObj(node) ? node : undefined
}

/** Errors that mean "this branch is not the one the value targets". */
const BRANCH_MISS = new Set(["type", "const", "enum"])

/** Pick the branch a value targets (anyOf / oneOf): clean one, else one with no type/const/enum miss, else the first. */
function pickBranch(branches) {
  return (
    branches.find((b) => b.length === 0) ??
    branches.find((b) => b.every((e) => !BRANCH_MISS.has(e.kind))) ??
    branches[0]
  )
}

/**
 * Validate one value against a JSON-schema node of the surface. Returns
 * `[{ kind, path, text }]` (kind: unknown-key | required | enum | const | type |
 * deprecated). Opaque nodes (description only) are left to the zod validator.
 * Supports `$ref` (resolved against `root`, default the node itself), `allOf`,
 * `anyOf`, `oneOf` (the branch is chosen by `const` / `enum` / `type` first),
 * `const`, and `additionalProperties` (`true` or a schema allows extra keys).
 */
export function validateValue(value, node, path, root = node, depth = 0) {
  const out = []
  if (!isObj(node) || depth > 32) return out
  if (isOpaque(node)) return out
  if (typeof node.$ref === "string") {
    const target = resolveRef(node.$ref, root)
    if (!target) out.push({ kind: "type", path, text: `unresolved $ref "${node.$ref}"` })
    else out.push(...validateValue(value, target, path, root, depth + 1))
    return out
  }
  if (Array.isArray(node.allOf)) {
    for (const b of node.allOf) out.push(...validateValue(value, b, path, root, depth + 1))
  }
  for (const key of ["anyOf", "oneOf"]) {
    if (Array.isArray(node[key])) {
      out.push(...pickBranch(node[key].map((b) => validateValue(value, b, path, root, depth + 1))))
    }
  }
  if ("const" in node && !Object.is(node.const, value)) {
    out.push({ kind: "const", path, text: `value ${JSON.stringify(value)} is not ${JSON.stringify(node.const)}` })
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
  // With anyOf / oneOf / allOf the branches own the key list: do not flag a key the branches declare.
  const composed = ["allOf", "anyOf", "oneOf"].some((k) => Array.isArray(node[k]))
  if (isObj(value) && (isObj(node.properties) || node.required)) {
    const props = isObj(node.properties) ? node.properties : {}
    for (const req of node.required ?? []) {
      if (!(req in value)) out.push({ kind: "required", path: join_(path, req), text: "required field missing" })
    }
    for (const [k, v] of Object.entries(value)) {
      const at = join_(path, k)
      const child = props[k]
      if (!child) {
        const extra = node.additionalProperties
        if (extra === true) continue
        if (isObj(extra)) out.push(...validateValue(v, extra, at, root, depth + 1))
        else if (isObj(node.properties) && !composed) out.push({ kind: "unknown-key", path: at, text: "unknown field" })
        continue
      }
      if (isDeprecatedDescription(child.description)) {
        out.push({ kind: "deprecated", path: at, text: "deprecated field" })
      }
      out.push(...validateValue(v, child, at, root, depth + 1))
    }
  } else if (Array.isArray(value) && isObj(node.items)) {
    value.forEach((item, i) => out.push(...validateValue(item, node.items, `${path}[${i}]`, root, depth + 1)))
  }
  return out
}
const join_ = (path, k) => (path ? `${path}.${k}` : k)

const NAME_KEYS = ["name", "toolName", "tool_name", "method", "function"]

/**
 * Run the nine checks (async: check 6 awaits the zod validator).
 *
 * @param {object} input
 * @param {{skill:string,file:string,text:string}[]} input.skills
 * @param {string[]} input.manifestSkills   names listed in manifest.json
 * @param {{name:string,inputSchema:object}[]} input.tools   tool-surface.json `tools`
 * @param {object[]} input.families   TOOL_FAMILY_DOCS
 * @param {string[]} input.verbs   VERBS of the CLI
 * @param {{journeyFamilies:string[],verbs:Record<string,{skill?:string,exception?:string}>}} input.cliVerbs
 * @param {Record<string,string>|string[]} input.renamed   old tool name -> current name
 * @param {(tool:string,args:unknown)=>Promise<{ok:true,value:unknown}|{ok:false,error:string}>} input.validate
 *   the real zod validation of a call (required: without it check 6 would be
 *   silently skipped, so its absence throws)
 * @returns {Promise<{check:number,file:string,detail:string}[]>}
 */
export async function runChecks({ skills, manifestSkills, tools, families, verbs, cliVerbs, renamed, validate }) {
  if (typeof validate !== "function") throw new TypeError("runChecks: `validate` is required (check 6 needs the zod validator)")
  const failures = []
  const pending = []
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
    for (const e of validateAgainstSchema(args, tool.inputSchema)) {
      fail(5, s.file, `${call.tool}: ${e.path || "(args)"}: ${e.text}`)
    }
    // 6. the real zod schema, awaited after the sync pass.
    pending.push(
      validate(call.tool, args)
        .then((r) => {
          if (!r.ok) return void fail(6, s.file, `${call.tool}: rejected by the zod schema: ${zodReason(r.error)}`)
          for (const k of missingKeys(args, r.value)) fail(6, s.file, `${call.tool}: ${k}: silently stripped by the zod schema`)
        })
        .catch((e) => fail(6, s.file, `${call.tool}: zod validation threw: ${zodReason(e?.message ?? e)}`)),
    )
  }

  function validateAgainstSchema(args, schema) {
    return validateValue(args, schema, "", schema)
  }

  await Promise.all(pending)

  // 8 (inline form is not checked), 9.
  const covered = new Set(families.flatMap((f) => (f.cliCommands ?? []).map((c) => c.verb)))
  for (const [verb, entry] of Object.entries(cliVerbs.verbs ?? {})) {
    if (!/^[a-z][a-z0-9-]*$/.test(verb)) {
      fail(9, "cli-verbs.json", `key "${verb}" is not a valid verb name (expected /^[a-z][a-z0-9-]*$/)`)
      continue
    }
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

/** The zod message of an MCP validation error, without the transport prefix. */
const zodReason = (e) => String(e).replace(/^.*?Invalid arguments for tool [^:]+:\s*/s, "").replace(/\s+/g, " ").trim().slice(0, 200)

const snippet = (s) => s.trim().replace(/\s+/g, " ").slice(0, 60)

/** CLI verbs: the `VERBS` set of packages/cli/src/cli.ts, read as text (the CLI is not imported). */
export function readCliVerbs(cliSourcePath) {
  const src = readFileSync(cliSourcePath, "utf8")
  const body = /const VERBS = new Set\(\[([\s\S]*?)\]\)/.exec(src)?.[1] ?? ""
  return [...body.matchAll(/"([a-z][a-z0-9-]*)"/g)].map((m) => m[1])
}
