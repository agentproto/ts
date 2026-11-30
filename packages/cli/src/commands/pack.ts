/**
 * agentproto pack skill — generate a versioned skill pack from a manifest
 * of source skills, the reverse of `agentproto install skill/<slug>`.
 *
 * Manifest format (JSON):
 * ```json
 * {
 *   "name": "agentproto-plugin",
 *   "description": "Operate and supervise a fleet ...",
 *   "version": "0.3.0",  // optional when --version is passed on the CLI
 *   "skills": ["slug1", "slug2", ...],
 *   "sourceDir": "${DEMO_APP_ROOT}/.claude/skills",  // optional; use env-var form when source lives in a private/external repo
 *   "author": { "name": "Name" },
 *   "keywords": ["kw1", "kw2", ...]
 * }
 * ```
 *
 * For each listed skill the tool resolves <sourceDir>/<skill>/ relative to
 * the manifest file's own directory (or uses --source when provided),
 * copies the entire skill directory into
 * <outDir>/<name>-v<version>/skills/<skill>/, reads each SKILL.md's YAML
 * frontmatter, regenerates .claude-plugin/plugin.json and README.md, and
 * appends a changelog entry when the version is bumped.
 *
 * --version <semver> overrides manifest.version (which becomes optional when
 * this is passed) — for a caller that drives the version from elsewhere,
 * e.g. a monorepo package's own package.json version, bumped by changesets.
 * Precedence mirrors --source: CLI flag wins over the manifest field.
 *
 * When the manifest's sourceDir lives in a *different* git repo from the
 * packager itself (e.g. demo-app/.claude/skills vs agentproto/ts),
 * relative resolution will fail. Two portable options, in precedence order:
 *   1. --source <absolute> — one-off override, wins over everything.
 *   2. sourceDir: "${SOME_ENV_VAR}/.claude/skills" — the manifest expands
 *      `${VAR}` against the environment before resolving, so the same
 *      manifest works on any machine that sets that var (e.g.
 *      DEMO_APP_ROOT=/path/to/demo-app in your shell profile).
 *      Referencing an unset var is a hard error, not a silent path.
 *
 * Relationship to install-skill.ts:
 *   pack skill (this)    → assembles a versioned pack directory from source
 *   install skill/<slug> → consumes a pack directory and installs into targets
 */

import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"

import {
  compareSemver,
  expandHome,
  parseSkillFrontmatter,
} from "./skill-install/pack-resolve.js"
import { pathExists } from "./skill-install/shared.js"
import { zipPackDir } from "./skill-install/zip-pack.js"
import type { SkillInfo } from "./skill-install/types.js"

// ── types ────────────────────────────────────────────────────────────────

/**
 * Expands `${VAR}` references in a manifest sourceDir against process.env.
 * An unset var is a hard error — a silently-empty substitution would turn
 * into a confusing "SOURCE MISSING" for an unrelated-looking path.
 */
function expandEnvVars(input: string): string {
  return input.replace(/\$\{(\w+)\}/g, (_match, name: string) => {
    const value = process.env[name]
    if (value === undefined) {
      throw new Error(
        `agentproto pack skill: manifest sourceDir references \${${name}}, but that environment variable is not set.`,
      )
    }
    return value
  })
}

interface PackManifest {
  name: string
  description: string
  // Optional: a caller driving the version from elsewhere (e.g. a package's
  // own package.json, bumped by changesets) passes --version instead. See
  // the --version flag below.
  version?: string
  skills: string[]
  sourceDir?: string
  author: { name: string }
  keywords: string[]
}

interface CliArgs {
  manifest: string
  source?: string
  version?: string
  bump?: "patch" | "minor" | "major"
  dryRun: boolean
  out: string
}

type BumpKind = "patch" | "minor" | "major"

// ── re-exports for testing ───────────────────────────────────────────────

export { compareSemver } from "./skill-install/pack-resolve.js"
export { bumpSemver, readManifest }

// ── public entry ─────────────────────────────────────────────────────────

export async function runPack(args: readonly string[]): Promise<number> {
  const subVerbIdx = args.findIndex((a) => !a.startsWith("-"))
  const subVerb = subVerbIdx === -1 ? undefined : args[subVerbIdx]
  const rest =
    subVerbIdx === -1
      ? [...args]
      : [...args.slice(0, subVerbIdx), ...args.slice(subVerbIdx + 1)]
  if (subVerb === "skill") {
    return runPackSkill(rest)
  }
  if (subVerb === "build") {
    return runPackBuild(rest)
  }

  // No sub-verb or unknown sub-verb
  process.stderr.write(
      `agentproto pack: unknown sub-command${subVerb ? " '" + subVerb + "'" : ""}.\n` +
      "Usage: agentproto pack skill --manifest <path> [--source <dir>] [--version <semver>] [--bump patch|minor|major] [--dry-run] [--out <dir>]\n" +
      "       agentproto pack build [dir] [--manifest <path>]\n",
  )
  return 2
}

/**
 * `agentproto pack build [dir]` — build a skill-pack PACKAGE (a monorepo
 * package like packages/skill-pack-<name>) from its src/skills/ into the two
 * shapes it ships as:
 *
 *  1. npm consumer (`agentproto install skill/<slug> --pack <manifest.name>`,
 *     or the bare npm dual-naming resolver once published): `skills/` +
 *     `.claude-plugin/plugin.json` copied flat to the PACKAGE ROOT, because
 *     pack-resolve.ts's npm lookup treats the resolved node_modules dir
 *     itself as the pack dir — no nested version folder.
 *  2. Claude Code / Anthropic consumer: a self-contained, versioned bundle
 *     directory at dist/<manifest.name>-v<version>/ (what `pack skill`
 *     naturally produces) plus its .zip, both attached to the GitHub
 *     release by .github/workflows/release.yml. Not published to npm —
 *     "files" in package.json only lists skills/ + .claude-plugin/.
 *
 * `--manifest <path>` builds from another manifest than `<dir>/manifest.json`
 * (the skill-pack-agentproto staging step writes a derived one to dist/gen/).
 *
 * Both come from ONE call to `runPackSkill` plus one directory copy and one
 * zip. The version is the package's own package.json version — changesets'
 * source of truth — never hand-declared in manifest.json. This replaces the
 * per-pack scripts/build.mjs copies that used to carry these semantics.
 */
export async function runPackBuild(args: readonly string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: { manifest: { type: "string" } },
  })

  if (positionals.length > 1) {
    process.stderr.write(
      "agentproto pack build: expected at most one positional argument ([dir], default cwd).\n",
    )
    return 2
  }

  const packageDir = resolve(process.cwd(), positionals[0] ?? ".")
  const packageJsonPath = join(packageDir, "package.json")
  // `--manifest <path>` swaps the pack manifest (e.g. a derived one a staging
  // step wrote); its `sourceDir` still resolves against the manifest's own
  // directory. Without it the package's own manifest.json is used.
  const manifestPath = values.manifest
    ? resolve(process.cwd(), values.manifest)
    : join(packageDir, "manifest.json")

  for (const p of [packageJsonPath, manifestPath]) {
    if (!(await pathExists(p))) {
      process.stderr.write(`agentproto pack build: not found: ${p}\n`)
      return 1
    }
  }

  try {
    const pkg: Record<string, unknown> = JSON.parse(
      await readFile(packageJsonPath, "utf8"),
    )
    const version = pkg.version
    if (typeof version !== "string") {
      process.stderr.write(
        `agentproto pack build: ${packageJsonPath} has no "version" — ` +
          "the package's own package.json version (changesets' source of truth) drives the build.\n",
      )
      return 1
    }
    const manifest = await readManifest(manifestPath)

    const stagingOut = join(packageDir, "dist", "staging")
    const code = await runPackSkill([
      "--manifest",
      manifestPath,
      "--out",
      stagingOut,
      "--version",
      version,
    ])
    if (code !== 0) return code

    const bundleDir = join(stagingOut, `${manifest.name}-v${version}`)

    // 1. Flatten skills/ + .claude-plugin/ up to the package root for npm
    //    consumption (pack-resolve.ts expects them there, unversioned).
    for (const entry of ["skills", ".claude-plugin"]) {
      const dest = join(packageDir, entry)
      await rm(dest, { recursive: true, force: true })
      await cp(join(bundleDir, entry), dest, { recursive: true })
    }

    // 2. Zip the self-contained versioned bundle for the Claude Code /
    //    Anthropic consumer — same technique claude-plugin.ts uses at
    //    install time, reused rather than reimplemented.
    const zipDest = join(packageDir, "dist", `${manifest.name}-v${version}.zip`)
    await mkdir(dirname(zipDest), { recursive: true })
    const { zipped, zipPath } = await zipPackDir(bundleDir, zipDest)

    process.stdout.write(
      `${typeof pkg.name === "string" ? pkg.name : manifest.name}: built skills/ + .claude-plugin/ (v${version})\n` +
        (zipped
          ? `  bundle zip: ${zipPath}\n`
          : `  warning: zip unavailable — bundle dir only: ${bundleDir}\n`),
    )
    return 0
  } catch (err) {
    const e = err as Error
    process.stderr.write(`${e.stack ?? e.message}\n`)
    return 1
  }
}

export async function runPackSkill(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: {
      manifest: { type: "string" },
      source: { type: "string" },
      version: { type: "string" },
      bump: { type: "string" },
      "dry-run": { type: "boolean" },
      out: { type: "string", default: ".skills" },
    },
  })

  if (!values.manifest) {
    process.stderr.write(
      "agentproto pack skill: --manifest <path> is required.\n",
    )
    return 2
  }

  const bumpRaw = values.bump
  if (
    bumpRaw !== undefined &&
    bumpRaw !== "patch" &&
    bumpRaw !== "minor" &&
    bumpRaw !== "major"
  ) {
    process.stderr.write(
      "agentproto pack skill: --bump must be one of: patch, minor, major.\n",
    )
    return 2
  }
  const bump = bumpRaw as BumpKind | undefined

  if (values.version !== undefined && !/^\d+\.\d+\.\d+/.test(values.version)) {
    process.stderr.write(
      `agentproto pack skill: --version '${values.version}' is not a valid semver (expected major.minor.patch).\n`,
    )
    return 2
  }

  const dryRun = values["dry-run"] === true

  // Resolve manifest path relative to cwd
  const manifestPath = resolve(process.cwd(), values.manifest)
  if (!(await pathExists(manifestPath))) {
    process.stderr.write(
      `agentproto pack skill: manifest not found: ${manifestPath}\n`,
    )
    return 1
  }

  const manifest: PackManifest = await readManifest(manifestPath)
  const manifestDir = dirname(manifestPath)

  if (!values.source && !manifest.sourceDir) {
    process.stderr.write(
      "agentproto pack skill: no source directory. " +
        "Either add sourceDir to the manifest or pass --source <absolute-path>.\n",
    )
    return 2
  }

  if (!values.version && !manifest.version) {
    process.stderr.write(
      "agentproto pack skill: no version. " +
        "Either add version to the manifest or pass --version <semver> (e.g. driven by the caller's own package.json).\n",
    )
    return 2
  }
  const baseVersion = (values.version ?? manifest.version) as string

  const sourceDir = values.source
    ? resolve(process.cwd(), expandHome(values.source))
    : resolve(manifestDir, expandEnvVars(manifest.sourceDir as string))
  const outDir = resolve(process.cwd(), values.out)

  // Determine the effective version
  let version = baseVersion
  const existingVersionDir = await resolveCurrentVersionDir(
    outDir,
    manifest.name,
  )
  let previousVersion: string | undefined
  if (existingVersionDir) {
    const verMatch = existingVersionDir.match(/-v(\d+\.\d+\.\d+)$/)
    if (verMatch) previousVersion = verMatch[1]
  }

  if (bump) {
    version = bumpSemver(previousVersion ?? baseVersion, bump)
  } else {
    // Use the resolved base version; if there's already a same-version dir it's a resync
    version = baseVersion
  }

  const packDirName = `${manifest.name}-v${version}`
  const packDir = join(outDir, packDirName)

  if (dryRun) {
    return runDryRun(manifest, packDir, sourceDir, previousVersion, version, bump)
  }

  // 1. Copy each skill directory from source into the pack
  const skills = await copySkills(sourceDir, packDir, manifest.skills)

  // 2. Generate .claude-plugin/plugin.json
  await generatePluginJson(packDir, manifest, version)

  // 3. Generate or update README.md
  // Read from any existing version dir to preserve prose sections
  // and previous changelog entries (read happens before write so
  // same-version resync works correctly).
  const previousReadmePath = existingVersionDir
    ? join(existingVersionDir, "README.md")
    : undefined
  const oldChangelog = previousReadmePath
    ? await extractChangelog(previousReadmePath)
    : undefined
  const oldProse = previousReadmePath
    ? await extractProseSection(previousReadmePath)
    : undefined

  await generateReadme(packDir, manifest, version, skills, oldProse, oldChangelog, bump)

  process.stdout.write(
    `agentproto: pack written to ${packDir}\n` +
      `  ${skills.length} skill(s) copied\n` +
      `  version ${version}${bump ? ` (bumped from ${previousVersion ?? baseVersion})` : existingVersionDir ? " (in-place resync)" : ""}\n`,
  )

  return 0
}

// ── manifest reading ─────────────────────────────────────────────────────

async function readManifest(path: string): Promise<PackManifest> {
  const raw = await readFile(path, "utf8")
  const data: Record<string, unknown> = JSON.parse(raw)

  if (
    typeof data.name !== "string" ||
    typeof data.description !== "string" ||
    (data.version !== undefined && typeof data.version !== "string") ||
    !Array.isArray(data.skills)
  ) {
    throw new Error(
      `pack manifest: missing or invalid required fields. ` +
        "Required: name (string), description (string), skills (array). " +
        "version (string) is optional in the manifest when --version is passed on the CLI.",
    )
  }

  if (data.sourceDir !== undefined && typeof data.sourceDir !== "string") {
    throw new Error("pack manifest: sourceDir must be a string when present.")
  }

  if (!data.skills.every((s) => typeof s === "string")) {
    throw new Error("pack manifest: skills must be an array of strings.")
  }

  const author =
    data.author && typeof data.author === "object" && !Array.isArray(data.author)
      ? (data.author as { name: string })
      : { name: "agentproto" }
  if (typeof author.name !== "string") {
    author.name = "agentproto"
  }

  const keywords = Array.isArray(data.keywords)
    ? (data.keywords as string[]).filter((k) => typeof k === "string")
    : []

  return {
    name: data.name,
    description: data.description,
    ...(typeof data.version === "string" ? { version: data.version } : {}),
    skills: data.skills as string[],
    ...(typeof data.sourceDir === "string" ? { sourceDir: data.sourceDir } : {}),
    author,
    keywords,
  }
}

// ── version resolution ───────────────────────────────────────────────────

async function resolveCurrentVersionDir(
  outDir: string,
  packName: string,
): Promise<string | null> {
  if (!(await pathExists(outDir))) return null

  let entries: string[]
  try {
    entries = await readdir(outDir)
  } catch {
    return null
  }

  const prefix = `${packName}-v`
  const candidates: { version: string; path: string }[] = []

  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue
    const version = entry.slice(prefix.length)
    if (!/^\d+\.\d+\.\d+/.test(version)) continue
    const fullPath = join(outDir, entry)
    try {
      const s = await stat(fullPath)
      if (s.isDirectory()) {
        candidates.push({ version, path: fullPath })
      }
    } catch {
      // skip
    }
  }

  if (candidates.length === 0) return null
  candidates.sort((a, b) => compareSemver(b.version, a.version))
  return candidates[0]?.path ?? null
}

function bumpSemver(current: string, kind: BumpKind): string {
  const m = current.match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!m) return current
  let major = Number(m[1])
  let minor = Number(m[2])
  let patch = Number(m[3])
  switch (kind) {
    case "major":
      major += 1
      minor = 0
      patch = 0
      break
    case "minor":
      minor += 1
      patch = 0
      break
    case "patch":
      patch += 1
      break
  }
  return `${major}.${minor}.${patch}`
}

// ── skill copying ────────────────────────────────────────────────────────

async function copySkills(
  sourceDir: string,
  packDir: string,
  skillSlugs: string[],
): Promise<SkillInfo[]> {
  const results: SkillInfo[] = []

  for (const slug of skillSlugs) {
    const srcSkillDir = join(sourceDir, slug)
    const srcSkillMd = join(srcSkillDir, "SKILL.md")

    if (!(await pathExists(srcSkillMd))) {
      process.stderr.write(
        `agentproto pack skill: source skill not found: ${srcSkillMd}\n`,
      )
      process.exitCode = 1
      throw new Error(`source skill not found: ${slug} at ${srcSkillDir}`)
    }

    const destSkillDir = join(packDir, "skills", slug)
    await rm(destSkillDir, { recursive: true, force: true })
    await mkdir(dirname(destSkillDir), { recursive: true })
    await cp(srcSkillDir, destSkillDir, { recursive: true })

    const fm = await parseSkillFrontmatter(destSkillDir)
    results.push(fm)
  }

  return results
}

// ── plugin.json ──────────────────────────────────────────────────────────

async function generatePluginJson(
  packDir: string,
  manifest: PackManifest,
  version: string,
): Promise<void> {
  const pluginDir = join(packDir, ".claude-plugin")
  await mkdir(pluginDir, { recursive: true })

  const plugin = {
    name: manifest.name,
    version,
    description: manifest.description,
    author: manifest.author,
    keywords: manifest.keywords,
  }

  await writeFile(
    join(pluginDir, "plugin.json"),
    JSON.stringify(plugin, null, 2) + "\n",
    "utf8",
  )
}

// ── README ───────────────────────────────────────────────────────────────

async function extractProseSection(readmePath: string): Promise<string | null> {
  try {
    const content = await readFile(readmePath, "utf8")
    const howItWorksIdx = content.indexOf("## How it works")
    if (howItWorksIdx === -1) return null
    const changelogIdx = content.indexOf("## Changelog", howItWorksIdx)
    return changelogIdx === -1
      ? content.slice(howItWorksIdx).trim()
      : content.slice(howItWorksIdx, changelogIdx).trim()
  } catch {
    return null
  }
}

async function extractChangelog(readmePath: string): Promise<string | null> {
  try {
    const content = await readFile(readmePath, "utf8")
    const idx = content.indexOf("## Changelog")
    if (idx === -1) return null
    return content.slice(idx).trim()
  } catch {
    return null
  }
}

async function generateReadme(
  packDir: string,
  manifest: PackManifest,
  version: string,
  skills: SkillInfo[],
  oldProse: string | null | undefined,
  oldChangelog: string | null | undefined,
  bump: BumpKind | undefined,
): Promise<void> {
  const lines: string[] = []

  // Title
  lines.push(
    `# ${manifest.name} — ${version}`,
    "",
    manifest.description,
    "",
  )

  // Table
  lines.push("## What's inside", "")
  lines.push("| Skill | Description |")
  lines.push("|-------|-------------|")
  for (const skill of skills) {
    const desc = skill.description
      .replace(/\s+/g, " ")
      .replace(/[|]/g, "\\|")
      .slice(0, 120)
    lines.push(`| **${skill.name}** | ${desc} |`)
  }
  lines.push("")

  // Prose section from previous README (How it works / Layering)
  if (oldProse) {
    lines.push(oldProse, "")
  }

  // Changelog
  lines.push("## Changelog", "")
  if (bump) {
    lines.push(`- **${version}** — TODO: describe changes`, "")
  }
  if (oldChangelog) {
    // Remove the "## Changelog" header from the old content (we already have it)
    const oldEntries = oldChangelog
      .replace(/^## Changelog\s*\n*/, "")
      .trim()
    if (oldEntries) {
      lines.push(oldEntries, "")
    }
  }

  // Remove trailing blank lines, keep single one
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop()
  }
  lines.push("") // one trailing newline

  await writeFile(join(packDir, "README.md"), lines.join("\n"), "utf8")
}

// ── dry-run ──────────────────────────────────────────────────────────────

async function runDryRun(
  manifest: PackManifest,
  packDir: string,
  sourceDir: string,
  previousVersion: string | undefined,
  newVersion: string,
  bump: BumpKind | undefined,
): Promise<number> {
  const out = [`[dry-run] agentproto pack skill`]

  if (bump) {
    out.push(
      `  version: ${previousVersion ?? manifest.version} → ${newVersion} (${bump})`,
    )
  } else if (previousVersion) {
    out.push(`  version: ${newVersion} (in-place resync)`)
  } else {
    out.push(`  version: ${newVersion} (fresh)`)
  }

  out.push(`  output: ${packDir}`)
  out.push(`  source: ${sourceDir}`)
  out.push(`  skills:`)
  for (const slug of manifest.skills) {
    const src = join(sourceDir, slug, "SKILL.md")
    const exists = await pathExists(src)
    const dest = join(packDir, "skills", slug)
    const existsInPack = await pathExists(join(dest, "SKILL.md"))
    if (!exists) {
      out.push(`    ❌ ${slug} — SOURCE MISSING`)
    } else if (existsInPack) {
      out.push(`    ~ ${slug} — will overwrite`)
    } else {
      out.push(`    + ${slug} — will copy`)
    }
  }

  process.stdout.write(out.join("\n") + "\n")
  return 0
}
