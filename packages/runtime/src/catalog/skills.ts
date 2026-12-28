/**
 * Skills half of the capabilities inventory and catalogue: installed skill
 * packs (daemon home plus the repo's local `.skills/` when run from a source
 * checkout) and, per installed harness, the skills directory it targets and
 * whether it exposes a `skills` spawn option.
 */

import { agentprotoHome, expandHomePath } from "../agentproto-home.js"
import { readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { AdapterListEntry } from "../http/http-adapter-types.js"
import type { AgentprotoConfig } from "../config/config.js"
import { harnessDefaultsMap } from "../config/spawn-defaults.js"
import type { CapabilitiesInventorySkills, SkillPackInventoryEntry, SkillsByHarnessEntry } from "./types.js"

export const EMPTY_SKILLS: CapabilitiesInventorySkills = {
  packs: [],
  byHarness: [],
  defaults: { global: [], byAdapter: {} },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const expandHome = expandHomePath

async function listSubdirs(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter(e => e.isDirectory()).map(e => e.name).sort()
  } catch {
    return []
  }
}

/** A "pack" is `<dir>/skills/<slug>/`, one folder per skill — same layout
 *  `packages/cli/src/commands/skill-install/pack-resolve.ts`'s `listSkills`
 *  reads for install. Only the directory names are surfaced here (no
 *  SKILL.md frontmatter parse) — this is a discovery inventory, not the
 *  install path. */
async function packSkills(packDir: string): Promise<string[]> {
  return listSubdirs(join(packDir, "skills"))
}

async function scanInstalledPacks(): Promise<SkillPackInventoryEntry[]> {
  const packsDir = join(agentprotoHome(), "packs")
  let entries: string[]
  try {
    entries = await readdir(packsDir)
  } catch {
    return []
  }
  const out: SkillPackInventoryEntry[] = []
  for (const entry of entries) {
    const packDir = join(packsDir, entry)
    try {
      const st = await stat(packDir)
      if (!st.isDirectory()) continue
    } catch {
      continue
    }
    const at = entry.lastIndexOf("@")
    const name = at > 0 ? entry.slice(0, at) : entry
    const version = at > 0 ? entry.slice(at + 1) : undefined
    out.push({
      name,
      ...(version ? { version } : {}),
      path: packDir,
      skills: await packSkills(packDir),
    })
  }
  return out
}

/** Local dev convenience: a repo checked out with its own `.skills/<name>/`
 *  packs (this repo's own default pack, before it's published) — found by
 *  walking up from this module's own file, same technique
 *  `pack-resolve.ts`'s `findRepoRoot` uses. Silently empty outside a repo
 *  checkout (a production install has no `.skills/` above it). */
async function scanRepoSkillsPacks(): Promise<SkillPackInventoryEntry[]> {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 10; i++) {
    const candidate = join(dir, ".skills")
    try {
      const st = await stat(candidate)
      if (st.isDirectory()) {
        const names = await listSubdirs(candidate)
        return Promise.all(
          names.map(async name => {
            const packDir = join(candidate, name)
            return { name, path: packDir, skills: await packSkills(packDir) }
          }),
        )
      }
    } catch {
      // not found at this level
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return []
}

const slugToCamel = (slug: string): string =>
  slug.replace(/-([a-z0-9])/g, (_m, c: string) => c.toUpperCase())

/** Dynamically import an already-installed adapter package and duck-type
 *  its manifest export — never throws: an adapter package that fails to
 *  import just gets no `target`/`spawnOption` below. */
async function readAdapterManifest(adapter: AdapterListEntry): Promise<Record<string, unknown> | undefined> {
  try {
    const mod: unknown = await import(adapter.packageName)
    if (!isRecord(mod)) return undefined
    const candidate = mod[slugToCamel(adapter.slug)] ?? mod.default ?? mod.handle
    return isRecord(candidate) ? candidate : undefined
  } catch {
    return undefined
  }
}

interface SkillsTargetShape {
  format: string
  dir?: string
  outDir?: string
  unit?: string
}

function asSkillsTarget(value: unknown): SkillsTargetShape | undefined {
  if (!isRecord(value) || typeof value.format !== "string") return undefined
  const out: SkillsTargetShape = { format: value.format }
  if (typeof value.dir === "string") out.dir = value.dir
  if (typeof value.outDir === "string") out.outDir = value.outDir
  if (typeof value.unit === "string") out.unit = value.unit
  return out
}

async function listInstalledForTarget(target: SkillsTargetShape): Promise<string[]> {
  // claude-plugin copies the WHOLE pack (including its own `skills/<slug>/`
  // layout) into `outDir` — so the installed set lives at `outDir/skills`,
  // same convention as `packSkills`. flat-dir copies one subdir per skill
  // straight into `dir`.
  const base =
    target.format === "claude-plugin"
      ? target.outDir
        ? join(expandHome(target.outDir), "skills")
        : undefined
      : target.dir
        ? expandHome(target.dir)
        : undefined
  return base ? listSubdirs(base) : []
}

/** Skills a harness discovers on its own, independent of the
 *  `metadata.skills` fan-out target — today only claude-code (`~/.claude/
 *  skills`, a plain per-skill folder convention unrelated to its plugin
 *  install dir). No other adapter in this repo declares a native
 *  discovery path. */
async function listNativeSkills(adapter: AdapterListEntry): Promise<string[]> {
  if (adapter.slug !== "claude-code") return []
  return listSubdirs(join(homedir(), ".claude", "skills"))
}

async function buildHarnessEntry(adapter: AdapterListEntry): Promise<SkillsByHarnessEntry> {
  const manifest = await readAdapterManifest(adapter)
  const metadata = manifest && isRecord(manifest.metadata) ? manifest.metadata : undefined
  const target = asSkillsTarget(metadata?.skills)
  const options = manifest && Array.isArray(manifest.options) ? manifest.options : []
  const spawnOption = options.some(o => isRecord(o) && o.id === "skills")
  const [installed, native] = await Promise.all([
    target ? listInstalledForTarget(target) : Promise.resolve<string[]>([]),
    listNativeSkills(adapter),
  ])
  return {
    adapter: adapter.slug,
    ...(target
      ? {
          target: {
            format: target.format,
            dir: (target.format === "claude-plugin" ? target.outDir : target.dir) ?? "",
            ...(target.unit ? { unit: target.unit } : {}),
          },
        }
      : {}),
    installed,
    native,
    spawnOption,
  }
}

export async function buildSkillsInventory(
  adapters: AdapterListEntry[],
  loadConfig: () => Promise<AgentprotoConfig>,
): Promise<CapabilitiesInventorySkills> {
  const cfg = await loadConfig()
  const defaults = {
    global: cfg.defaults?.skills ?? [],
    byAdapter: Object.fromEntries(
      Object.entries(harnessDefaultsMap(cfg.defaults))
        .filter(([, v]) => (v.skills?.length ?? 0) > 0)
        .map(([slug, v]) => [slug, v.skills ?? []]),
    ),
  }
  const [installedPacks, repoPacks, byHarness] = await Promise.all([
    scanInstalledPacks(),
    scanRepoSkillsPacks(),
    Promise.all(adapters.map(buildHarnessEntry)),
  ])
  return { packs: [...installedPacks, ...repoPacks], byHarness, defaults }
}
