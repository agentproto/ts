#!/usr/bin/env node
/**
 * Staging step of the pack build.
 *
 * Reads the tool surface (`@agentproto/runtime/tool-surface.json`), the tool
 * family docs (`@agentproto/runtime/tool-docs`) and `src/skills/`, then writes
 * `dist/gen/`:
 *
 *   dist/gen/skills/<skill>/...               copy of each source skill, every
 *                                             `<!-- tools:<family> -->` line
 *                                             replaced by the family block
 *   dist/gen/skills/ap-tool-index/SKILL.md    the index skill
 *   dist/gen/skills/ap-tool-index/reference/<family>.md
 *   dist/gen/manifest.json                    derived manifest (`pack build --manifest`)
 *
 * Other markers (any `.md` of a skill):
 *   <!-- gen:tool-count -->    number of tools in the surface
 *   <!-- gen:skills-table -->  table of every skill but the master card
 *
 * Hard errors: surface missing, a marker naming an unknown family, a marker
 * left in the output. Nothing generated is committed (`dist/` is ignored).
 */
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, relative } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  deriveManifest,
  renderFamilyBlock,
  renderIndexSkill,
  renderReferencePage,
  renderSkillsTable,
} from "./render/index.mjs"

const MASTER = "agentproto"
const INDEX = "ap-tool-index"
const FAMILY_MARKER = /^[ \t]*<!-- tools:([A-Za-z0-9_-]+) -->[ \t]*$/gm
const COUNT_MARKER = /<!-- gen:tool-count -->/g
const TABLE_MARKER = /^[ \t]*<!-- gen:skills-table -->[ \t]*$/gm
// A marker that survived (an inline code mention, preceded by a backtick, is prose).
const LEFTOVER = /(?<!`)<!--\s*(?:tools|gen):[^>]*-->/

export function parseDescription(skillMd, name) {
  const fm = /^---\n([\s\S]*?)\n---/.exec(skillMd)
  if (!fm) throw new Error(`skill "${name}": no frontmatter`)
  const lines = fm[1].split("\n")
  const at = lines.findIndex((l) => l.startsWith("description:"))
  if (at === -1) throw new Error(`skill "${name}": no description in the frontmatter`)
  const raw = lines[at].slice("description:".length).trim()
  let text
  if (raw === "" || /^[>|][+-]?$/.test(raw)) {
    // Block scalar or plain value continued on indented lines: join them.
    const cont = []
    for (const l of lines.slice(at + 1)) {
      if (l.trim() !== "" && !/^\s/.test(l)) break
      cont.push(l.trim())
    }
    text = cont.filter(Boolean).join(" ")
  } else if (raw.startsWith('"')) text = JSON.parse(raw)
  else if (raw.startsWith("'")) text = raw.slice(1, -1).replace(/''/g, "'")
  else text = raw
  if (!text) throw new Error(`skill "${name}": empty description`)
  return text
}

async function listMarkdown(dir) {
  const out = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...(await listMarkdown(p)))
    else if (e.name.endsWith(".md")) out.push(p)
  }
  return out
}

/**
 * Pure staging: returns `{ files: Map<relPath, content>, manifest }`-like data
 * written by `generate`. Kept separate from disk reads where possible.
 */
export async function generate({ packageDir, surface, families, legacy, log = () => {} }) {
  const srcSkills = join(packageDir, "src", "skills")
  const genDir = join(packageDir, "dist", "gen")
  const outSkills = join(genDir, "skills")
  const manifest = JSON.parse(await readFile(join(packageDir, "manifest.json"), "utf8"))
  const familyByName = new Map(families.map((f) => [f.family, f]))

  const skillNames = (await readdir(srcSkills, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && existsSync(join(srcSkills, e.name, "SKILL.md")))
    .map((e) => e.name)
    .sort()
  if (skillNames.includes(INDEX)) {
    throw new Error(`src/skills/${INDEX} must not exist: that skill is generated`)
  }

  await rm(genDir, { recursive: true, force: true })
  await mkdir(outSkills, { recursive: true })

  // 1. Copy every skill, then resolve its family markers.
  const claims = {}
  for (const name of skillNames) {
    await cp(join(srcSkills, name), join(outSkills, name), { recursive: true })
    for (const file of await listMarkdown(join(outSkills, name))) {
      const where = `${name}/${relative(join(outSkills, name), file)}`
      let text = await readFile(file, "utf8")
      text = text.replace(FAMILY_MARKER, (_m, fam) => {
        const doc = familyByName.get(fam)
        if (!doc) {
          throw new Error(`${where}: marker names unknown tool family "${fam}" (known: ${[...familyByName.keys()].sort().join(", ")})`)
        }
        if (claims[fam] && claims[fam] !== name) {
          throw new Error(`family "${fam}" is claimed by both "${claims[fam]}" and "${name}"`)
        }
        claims[fam] = name
        return renderFamilyBlock(doc, surface)
      })
      text = text.replace(COUNT_MARKER, String(surface.tools.length))
      await writeFile(file, text)
    }
  }

  // 2. The index skill and its reference pages.
  const indexDir = join(outSkills, INDEX)
  await mkdir(join(indexDir, "reference"), { recursive: true })
  await writeFile(join(indexDir, "SKILL.md"), renderIndexSkill({ families, surface, legacy, claims }))
  for (const doc of families) {
    await writeFile(join(indexDir, "reference", `${doc.family}.md`), renderReferencePage(doc, surface))
  }

  // 3. Skills table in the master card (needs every description, index included).
  const described = []
  for (const name of [...skillNames, INDEX]) {
    described.push({ name, description: parseDescription(await readFile(join(outSkills, name, "SKILL.md"), "utf8"), name) })
  }
  const table = renderSkillsTable(described.filter((s) => s.name !== MASTER))
  for (const name of [...skillNames, INDEX]) {
    for (const file of await listMarkdown(join(outSkills, name))) {
      const text = await readFile(file, "utf8")
      if (TABLE_MARKER.test(text)) {
        TABLE_MARKER.lastIndex = 0
        await writeFile(file, text.replace(TABLE_MARKER, () => table))
      }
      TABLE_MARKER.lastIndex = 0
    }
  }

  // 4. No marker may survive.
  for (const name of [...skillNames, INDEX]) {
    for (const file of await listMarkdown(join(outSkills, name))) {
      const m = LEFTOVER.exec(await readFile(file, "utf8"))
      if (m) throw new Error(`marker left in the output of ${name}/${relative(join(outSkills, name), file)}: ${m[0]}`)
    }
  }

  // 5. Derived manifest.
  // `sourceDir` resolves against the manifest's own directory (dist/gen/).
  const derived = { ...deriveManifest(manifest, skillNames, INDEX), sourceDir: "./skills" }
  await writeFile(join(genDir, "manifest.json"), `${JSON.stringify(derived, null, 2)}\n`)
  log(`gen-skills: ${skillNames.length} skills + ${INDEX} (${families.length} families, ${surface.tools.length} tools) -> ${genDir}`)
  return { genDir, claims, manifest: derived }
}

async function main() {
  const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..")
  const require = createRequire(join(packageDir, "package.json"))
  let surfacePath
  try {
    surfacePath = require.resolve("@agentproto/runtime/tool-surface.json")
  } catch {
    surfacePath = null
  }
  if (!surfacePath || !existsSync(surfacePath)) {
    throw new Error("tool surface missing: build @agentproto/runtime first (dist/tool-surface.json)")
  }
  const surface = JSON.parse(await readFile(surfacePath, "utf8"))
  const docs = await import(pathToFileURL(require.resolve("@agentproto/runtime/tool-docs")).href)
  await generate({
    packageDir,
    surface,
    families: docs.TOOL_FAMILY_DOCS,
    legacy: docs.LEGACY_UNDOCUMENTED_TOOLS,
    log: (m) => process.stdout.write(`${m}\n`),
  })
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err) => {
    process.stderr.write(`gen-skills: ${err.message}\n`)
    process.exit(1)
  })
}
