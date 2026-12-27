/**
 * `.agentapp` pack / unpack core (AIP-53 §"The `.agentapp` package format").
 *
 * PACK   walks the app dir (skipping `node_modules/` and `.git/` at any
 *        depth), applies the APP.md `package` include/exclude rules (plus
 *        RELEASE_DEFAULT_EXCLUDE in release mode), stages ONLY the selected
 *        files (rewriting APP.md without `ui.build` when stripping), writes a
 *        `manifest.json` at the bundle root, and tars the staged CONTENTS
 *        with system `tar`, so extraction yields `manifest.json` +
 *        `.agentproto/` + loose files at the top level.
 *
 * UNPACK extracts to a fresh temp dir, reads `manifest.json`, validates
 *        `format === "agentapp/v1"`, checks that the archive holds exactly
 *        the listed files, recomputes the aggregate SHA over them and
 *        compares it to `manifest.sha256`, checks the manifest's id and
 *        version against APP.md, then moves the
 *        restored contents (WITHOUT `manifest.json` — it is a bundle
 *        artifact, not part of the app) into the destination dir.
 *
 * The SHA is over file contents ONLY (excluding manifest.json), fed in the
 * manifest `files` order (pack already sorts them), accumulated into one
 * hasher so bundling-scale trees don't load into memory.
 *
 * Both entries throw {@link AgentAppPackError}; `code` lets a caller (the
 * CLI, the daemon's remote install) map failures without parsing messages.
 */

import { validateDataBundle } from "./data-bundle.js"
import { moduleBundleProblem } from "./module-files.js"
import { dataDefinitionError } from "./data-definition.js"
import type { AppDataDefinition } from "./types.js"
import { copyFile, cp, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { basename, dirname, isAbsolute, join, normalize, posix, resolve } from "node:path"
import { tmpdir } from "node:os"
import { spawn } from "node:child_process"

import { readFrontMatter, writeFrontMatter } from "@agentproto/manifest/front-matter"

export const AGENTAPP_FORMAT = "agentapp/v1" as const
const DEFAULT_VERSION = "0.1.0"

/** Directory names skipped at any depth while walking/copying an app dir. */
const SKIP_DIR_NAMES = new Set(["node_modules", ".git"])

/** The manifest.json written at the bundle root (and validated on unpack). */
export interface AgentAppManifest {
  format: typeof AGENTAPP_FORMAT
  id: string
  name?: string
  version: string
  description?: string
  agents: string[]
  workflows: string[]
  ui?: string[]
  files: string[]
  fileCount: number
  totalSize: number
  sha256: string
  createdAt: string
  agentprotoVersion: string
}

/** A file discovered under the app dir, with its size for the manifest. */
export interface BundleFile {
  path: string
  size: number
}

export type AgentAppPackErrorCode =
  | "not-an-app"
  | "bundle-not-found"
  | "tar-failed"
  | "missing-manifest"
  | "malformed-manifest"
  | "unsupported-format"
  | "unsafe-path"
  | "unlisted-file"
  | "duplicate-name"
  | "digest-mismatch"
  | "manifest-mismatch"
  | "invalid-package"
  | "missing-ui"
  | "forbidden-content"
  | "invalid-deny-rules"
  | "invalid-data"

export class AgentAppPackError extends Error {
  readonly code: AgentAppPackErrorCode
  constructor(code: AgentAppPackErrorCode, message: string) {
    super(message)
    this.name = "AgentAppPackError"
    this.code = code
  }
}

/** `.agentproto/APP.md` frontmatter, digested into bundle metadata. */
interface AppMeta {
  id: string
  name?: string
  version: string
  description?: string
  agents: string[]
  workflows: string[]
  ui?: string[]
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

/** Derive a filesystem-safe id from a possibly scoped/odd app id. */
export function safeId(id: unknown): string {
  return String(id || "app").replace(/^@/, "").replace(/[^A-Za-z0-9._-]+/g, "-")
}

/** Narrow an unknown parsed JSON value to the manifest shape. */
export function isManifest(value: unknown): value is AgentAppManifest {
  if (typeof value !== "object" || value === null) return false
  const m = value as Record<string, unknown>
  return (
    typeof m.format === "string" &&
    typeof m.id === "string" &&
    typeof m.version === "string" &&
    Array.isArray(m.agents) &&
    Array.isArray(m.workflows) &&
    Array.isArray(m.files) &&
    typeof m.fileCount === "number" &&
    typeof m.totalSize === "number" &&
    typeof m.sha256 === "string"
  )
}

/**
 * Recursively collect every regular file under root as relative paths,
 * skipping any `node_modules/` or `.git/` directory at any depth — a `ui/`
 * source tree ships both, and bundling either would balloon the .agentapp
 * for no benefit (they're never part of the shipped app).
 */
export async function collectFiles(root: string): Promise<BundleFile[]> {
  const files: BundleFile[] = []
  async function walk(relDir: string): Promise<void> {
    const absDir = join(root, relDir)
    for (const entry of await readdir(absDir, { withFileTypes: true })) {
      if (entry.isDirectory() && SKIP_DIR_NAMES.has(entry.name)) continue
      const rel = relDir ? join(relDir, entry.name) : entry.name
      const abs = join(absDir, entry.name)
      if (entry.isDirectory()) {
        await walk(rel)
      } else if (entry.isFile()) {
        const st = await stat(abs)
        files.push({ path: rel, size: st.size })
      }
    }
  }
  await walk("")
  return files
}

/** Aggregate sha256 over the concatenated bytes of the given files. */
export async function aggregateSha256(root: string, files: readonly string[]): Promise<string> {
  const hash = createHash("sha256")
  for (const file of files) {
    hash.update(await readFile(join(root, file)))
  }
  return hash.digest("hex")
}

/**
 * Run system `tar` with the given args, resolving the exit code (0 = ok).
 * Uses `spawn` + an exit handler so the awaited promise actually tracks
 * process completion cross-platform (BSD/macOS and GNU tar).
 */
function runTar(args: string[], opts?: { cwd?: string }): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("tar", args, { stdio: "ignore", cwd: opts?.cwd })
    child.once("error", reject)
    child.once("exit", (code) => resolvePromise(code ?? 0))
  })
}

/** Pull ids from an `[{id, path}]` (or bare-string) array. */
function extractIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry === "string") {
      if (entry) out.push(entry)
    } else if (entry && typeof entry === "object") {
      const id = (entry as { id?: unknown }).id
      if (typeof id === "string" && id) out.push(id)
    }
  }
  return out
}

/** Basenames for a path/`{path}`/array-of-either frontmatter field. */
function extractPaths(front: Record<string, unknown>, key: string): string[] | undefined {
  const value = front[key]
  if (value === undefined || value === null) return undefined
  const items = Array.isArray(value) ? value : [value]
  const out: string[] = []
  for (const item of items) {
    if (typeof item === "string") {
      if (item) out.push(basename(item))
    } else if (item && typeof item === "object") {
      const p = (item as { path?: unknown }).path
      if (typeof p === "string" && p) out.push(basename(p))
    }
  }
  return out.length > 0 ? out : undefined
}

/** Extract bundle metadata from APP.md frontmatter. */
function extractMeta(front: Record<string, unknown>): AppMeta {
  const id =
    typeof front.id === "string" && front.id.length > 0
      ? front.id
      : typeof front.slug === "string" && front.slug.length > 0
        ? front.slug
        : "app"
  const version =
    typeof front.version === "string" && front.version.length > 0
      ? front.version
      : DEFAULT_VERSION
  const name = typeof front.name === "string" ? front.name : undefined
  const description = typeof front.description === "string" ? front.description : undefined
  const ui = extractPaths(front, "ui")

  return {
    id,
    ...(name !== undefined ? { name } : {}),
    version,
    ...(description !== undefined ? { description } : {}),
    agents: extractIds(front.agents),
    workflows: extractIds(front.workflows),
    ...(ui !== undefined ? { ui } : {}),
  }
}

/**
 * Release-mode default excludes: dev-only trees and artifacts that must never
 * ship in a published `.agentapp` (UI sources, docs, runtime data, scripts,
 * dev harnesses, tests, repo docs and tooling config, logs, source maps, env
 * files). Nothing the runtime reads: an installed app is its
 * `.agentproto/` tree plus the files its workflows import. APP.md
 * `package.exclude` ADDS to this list in release mode; it never removes
 * from it. `LICENSE` / `NOTICE` are deliberately NOT excluded.
 */
export const RELEASE_DEFAULT_EXCLUDE: readonly string[] = [
  "ui/**",
  "docs/**",
  "data/**",
  "scripts/**",
  // Store listing sources (APP.md `store:`): published next to the catalog
  // entry, never needed by an installed app.
  "store/**",
  // Root-level only: `**/dev/**` would also drop a shipped agent named
  // `dev` (`.agentproto/agents/dev/`); `ui/dev/` is covered by `ui/**`.
  // Same for `test/` and `tests/`.
  "dev/**",
  "test/**",
  "tests/**",
  // Test files and folders anywhere (a workflow's `foo.test.mjs` next to
  // its `entry.mjs`); these names are never a runtime import.
  "**/__tests__/**",
  "**/*.test.*",
  "**/*.spec.*",
  // Repo docs at the app root (the catalog entry carries the description).
  "README.md",
  "CHANGELOG.md",
  "CONTRIBUTING.md",
  // Repo and editor tooling.
  ".github/**",
  ".vscode/**",
  ".idea/**",
  ".gitignore",
  ".editorconfig",
  "tsconfig*.json",
  "vitest.config.*",
  "jest.config.*",
  "eslint.config.*",
  ".eslintrc*",
  ".prettierrc*",
  "**/*.log",
  "**/*.map",
  "**/.DS_Store",
  "**/.env",
  "**/.env.*",
]

/**
 * Release-mode refusals by file name: internal working notes (briefs,
 * handoffs, scratch/worklog files) that must never ship in a published
 * `.agentapp`. Matched on the relative path of every selected file, so they
 * also catch a file an APP.md `package.include` re-adds.
 */
export const RELEASE_FORBIDDEN_PATHS: readonly string[] = [
  "**/*BRIEF*.md",
  "**/HANDOFF*.md",
  "**/*-HANDOFF.md",
  "**/WORKLOG*",
  "**/SCRATCH*",
  "**/.claude/**",
  "**/CLAUDE.md",
]

/**
 * Operator-supplied refusal rules. The names to refuse (private product
 * names, internal report paths) are NOT part of this package: the caller
 * supplies them from its own configuration. Both lists are optional.
 */
export interface PackDenyRules {
  /** Globs over the bundle-relative path (same syntax as `package.exclude`). */
  paths?: string[]
  /** Regular expression sources, matched case-insensitively against the text
   *  of every text file that would ship, and against catalog metadata. A text
   *  file over 8 MiB cannot be scanned and is refused (fail closed); binary
   *  files are skipped. */
  content?: string[]
}

/** One refused file (or metadata field) and the rule that refused it. */
export interface PackDenyViolation {
  path: string
  kind: "path" | "content" | "unscannable"
  /** The glob or regexp source that matched (never the matched text). */
  rule: string
}

const MAX_SCANNED_BYTES = 8 * 1024 * 1024

/** Validate caller-supplied deny rules. Throws `invalid-deny-rules`. */
export function readDenyRules(raw: unknown): PackDenyRules {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new AgentAppPackError("invalid-deny-rules", "deny rules must be an object with `paths` and/or `content`.")
  }
  const r = raw as Record<string, unknown>
  const list = (key: "paths" | "content"): string[] | undefined => {
    const v = r[key]
    if (v === undefined) return undefined
    if (!Array.isArray(v) || v.some((s) => typeof s !== "string" || s.trim() === "")) {
      throw new AgentAppPackError("invalid-deny-rules", `deny rules \`${key}\` must be an array of non-empty strings.`)
    }
    return v as string[]
  }
  const paths = list("paths")
  const content = list("content")
  for (const src of content ?? []) {
    try {
      new RegExp(src, "i")
    } catch {
      throw new AgentAppPackError("invalid-deny-rules", `deny rules \`content\` has an invalid regular expression: ${src}`)
    }
  }
  return { ...(paths !== undefined ? { paths } : {}), ...(content !== undefined ? { content } : {}) }
}

/** Result of {@link readFileForScan}: a discriminated union, so file content can never be mistaken for a marker. */
type ScanRead = { kind: "text"; text: string } | { kind: "binary" } | { kind: "too-large" }

/**
 * Read a file for the content scan: `text` when it looks like text (no NUL
 * byte in its first 8 KiB), `binary` when it does not, and `too-large` for a
 * text file over {@link MAX_SCANNED_BYTES}: the caller fails closed on that
 * one instead of letting an unscanned file through.
 */
async function readFileForScan(abs: string, size: number): Promise<ScanRead> {
  if (size > MAX_SCANNED_BYTES) {
    const fh = await open(abs, "r")
    try {
      const head = Buffer.alloc(8192)
      const { bytesRead } = await fh.read(head, 0, head.length, 0)
      return head.subarray(0, bytesRead).includes(0) ? { kind: "binary" } : { kind: "too-large" }
    } finally {
      await fh.close()
    }
  }
  const buf = await readFile(abs)
  return buf.subarray(0, 8192).includes(0) ? { kind: "binary" } : { kind: "text", text: buf.toString("utf8") }
}

/**
 * Check the files that would ship against the built-in working-notes names
 * (release mode) and the caller's {@link PackDenyRules}. Returns every
 * violation; the caller decides. `extraText` scans non-file metadata
 * (catalog entry, listing text) against the content rules.
 */
export async function findPackDenyViolations(input: {
  root: string
  files: readonly BundleFile[]
  release: boolean
  deny?: PackDenyRules
  extraText?: Readonly<Record<string, string>>
}): Promise<PackDenyViolation[]> {
  // Built-in working-notes names match regardless of case (`task-brief.md`);
  // the operator's own path globs keep the exact case they were written in.
  const pathRules = [
    ...(input.release ? RELEASE_FORBIDDEN_PATHS : []).map((glob) => ({ glob, re: new RegExp(globToRegExp(glob).source, "i") })),
    ...(input.deny?.paths ?? []).map((glob) => ({ glob, re: globToRegExp(glob) })),
  ]
  const contentRules = (input.deny?.content ?? []).map((src) => ({ src, re: new RegExp(src, "i") }))
  const out: PackDenyViolation[] = []
  for (const f of input.files) {
    const p = toPosix(f.path)
    const byPath = pathRules.find((r) => r.re.test(p))
    if (byPath !== undefined) {
      out.push({ path: p, kind: "path", rule: byPath.glob })
      continue
    }
    if (contentRules.length === 0) continue
    // The path itself is scanned too: a private name in a file name leaks.
    const nameHit = contentRules.find((r) => r.re.test(p))
    if (nameHit !== undefined) {
      out.push({ path: p, kind: "content", rule: nameHit.src })
      continue
    }
    const read = await readFileForScan(join(input.root, f.path), f.size)
    if (read.kind === "binary") continue
    if (read.kind === "too-large") {
      out.push({ path: p, kind: "unscannable", rule: `text file over ${MAX_SCANNED_BYTES} bytes` })
      continue
    }
    const hit = contentRules.find((r) => r.re.test(read.text))
    if (hit !== undefined) out.push({ path: p, kind: "content", rule: hit.src })
  }
  for (const [name, text] of Object.entries(input.extraText ?? {})) {
    const hit = contentRules.find((r) => r.re.test(text))
    if (hit !== undefined) out.push({ path: name, kind: "content", rule: hit.src })
  }
  return out
}

/** Throws `forbidden-content` when any violation was found. */
export function assertNoPackDenyViolations(violations: readonly PackDenyViolation[]): void {
  if (violations.length === 0) return
  const lines = violations.map((v) => `  ${v.path} (${v.kind} rule: ${v.rule})`)
  throw new AgentAppPackError(
    "forbidden-content",
    `refusing to pack: ${violations.length} file(s) must not ship in a published bundle ` +
      `(internal working notes or a refused name):\n${lines.join("\n")}`,
  )
}

/** APP.md `package` block — what a `.agentapp` ships. All fields optional. */
export interface AppPackageRules {
  /** When set, only files matching one of these globs ship (APP.md and the
   *  `ui.path` entry + its `assets/` are always kept). */
  include?: string[]
  /** Files matching any of these globs are dropped. */
  exclude?: string[]
  /** Remove `ui.build` from the packed APP.md. Default: true in release mode,
   *  false otherwise. */
  stripBuild?: boolean
}

/**
 * Glob → RegExp over a `/`-separated relative path. `**` spans any number of
 * segments (including none when followed by `/`), `*` stays inside one
 * segment. No braces, no negation, no `?` — enough for package rules without
 * a glob dependency.
 */
export function globToRegExp(glob: string): RegExp {
  const g = glob.replace(/^\.\//, "")
  let re = ""
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!
    if (c === "*") {
      if (g[i + 1] === "*") {
        i++
        if (g[i + 1] === "/") {
          i++
          re += "(?:.*/)?"
        } else {
          re += ".*"
        }
      } else {
        re += "[^/]*"
      }
    } else if ("\\^$+?.()|{}[]".includes(c)) {
      re += "\\" + c
    } else {
      re += c
    }
  }
  return new RegExp(`^${re}$`)
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/")
}

function matchesAny(path: string, globs: readonly RegExp[]): boolean {
  const p = toPosix(path)
  return globs.some((re) => re.test(p))
}

/** Read + validate the APP.md `package` block. Throws `invalid-package`. */
export function readPackageRules(front: Record<string, unknown>): AppPackageRules {
  const raw = front.package
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new AgentAppPackError("invalid-package", "APP.md `package` must be an object.")
  }
  const r = raw as Record<string, unknown>
  const list = (key: "include" | "exclude"): string[] | undefined => {
    const v = r[key]
    if (v === undefined) return undefined
    if (!Array.isArray(v) || v.some((s) => typeof s !== "string" || s.trim() === "")) {
      throw new AgentAppPackError(
        "invalid-package",
        `APP.md \`package.${key}\` must be an array of non-empty glob strings.`,
      )
    }
    return v as string[]
  }
  if (r.stripBuild !== undefined && typeof r.stripBuild !== "boolean") {
    throw new AgentAppPackError("invalid-package", "APP.md `package.stripBuild` must be a boolean.")
  }
  const include = list("include")
  const exclude = list("exclude")
  return {
    ...(include !== undefined ? { include } : {}),
    ...(exclude !== undefined ? { exclude } : {}),
    ...(typeof r.stripBuild === "boolean" ? { stripBuild: r.stripBuild } : {}),
  }
}

/** APP.md `ui.path` (string or `{path}`) as a posix path relative to the app
 *  dir, or undefined when absent / absolute / escaping the app dir. */
function uiRelPath(front: Record<string, unknown>): string | undefined {
  const ui = front.ui
  const raw =
    typeof ui === "string"
      ? ui
      : ui && typeof ui === "object" && !Array.isArray(ui) && typeof (ui as { path?: unknown }).path === "string"
        ? (ui as { path: string }).path
        : undefined
  if (raw === undefined || raw === "" || isAbsolute(raw)) return undefined
  const rel = posix.normalize(toPosix(raw)).replace(/^\.\//, "")
  if (rel.startsWith("../") || rel === "..") return undefined
  return rel
}

/**
 * Package `appDir` (must hold `.agentproto/APP.md`) into a `.agentapp`.
 * Without `out`, the file is `<safeId>-<version>.agentapp` in the cwd.
 *
 * File selection: every file under `appDir` minus `node_modules/`/`.git/`,
 * then the APP.md `package` rules (`include` restricts, `exclude` drops). In
 * `release` mode {@link RELEASE_DEFAULT_EXCLUDE} is added to `exclude`, the
 * built `ui.path` must be in the bundle (`missing-ui` otherwise), and
 * `ui.build` is stripped from the packed APP.md (override with
 * `package.stripBuild`). `.agentproto/APP.md`, the `ui.path` entry and the
 * files under its sibling `assets/` dir always ship. Only the selected files
 * are staged, and the SHA covers the staged bytes (so a rewritten APP.md is
 * what gets hashed). Before staging, the selection is checked: in release
 * mode a file named like internal working notes
 * ({@link RELEASE_FORBIDDEN_PATHS}) is refused, and the caller's `deny`
 * rules (path globs, content patterns) apply in every mode; any hit throws
 * `forbidden-content` listing every offending file.
 */
export async function packApp(input: {
  appDir: string
  out?: string
  release?: boolean
  /** Caller-supplied refusal rules (see {@link PackDenyRules}). */
  deny?: PackDenyRules
}): Promise<{ file: string; manifest: AgentAppManifest }> {
  const appDirAbs = resolve(input.appDir)
  const release = input.release === true

  const appMdPath = join(appDirAbs, ".agentproto", "APP.md")
  if (!(await pathExists(appMdPath))) {
    throw new AgentAppPackError(
      "not-an-app",
      `${appDirAbs} is not an agentproto app (missing ${appMdPath}).`,
    )
  }

  const raw = await readFile(appMdPath, "utf8")
  const parsedAppMd = readFrontMatter(raw)
  const front = parsedAppMd.data as Record<string, unknown>
  const meta = extractMeta(front)
  const rules = readPackageRules(front)

  const outAbs =
    input.out !== undefined
      ? resolve(input.out)
      : resolve(process.cwd(), `${safeId(meta.id)}-${meta.version}.agentapp`)
  await mkdir(dirname(outAbs), { recursive: true })

  const appMdRel = ".agentproto/APP.md"
  const uiRel = uiRelPath(front)
  const uiAssetsPrefix = uiRel !== undefined ? `${posix.dirname(uiRel)}/assets/`.replace(/^\.\//, "") : undefined
  const includeRes = rules.include?.map(globToRegExp)
  const excludeRes = [...(release ? RELEASE_DEFAULT_EXCLUDE : []), ...(rules.exclude ?? [])].map(globToRegExp)
  const alwaysShip = (p: string): boolean =>
    p === appMdRel || p === uiRel || (uiAssetsPrefix !== undefined && p.startsWith(uiAssetsPrefix))

  const selected = (await collectFiles(appDirAbs))
    .filter((f) => f.path !== "manifest.json")
    .filter((f) => join(appDirAbs, f.path) !== outAbs)
    .filter((f) => {
      const p = toPosix(f.path)
      if (alwaysShip(p)) return true
      if (includeRes !== undefined && !matchesAny(p, includeRes)) return false
      return !matchesAny(p, excludeRes)
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  assertDistinctNames(selected.map((f) => f.path))

  if (front.data !== null && typeof front.data === "object" &&
    ("types" in front.data || "binds" in front.data)) {
    const error = dataDefinitionError(front.data)
    if (error !== undefined) throw new AgentAppPackError("invalid-data", error)
    await validateDataBundle(appDirAbs, front.data as AppDataDefinition, new Set(selected.map(file => toPosix(file.path))))
      .catch((cause: unknown) => {
        throw new AgentAppPackError("invalid-data", cause instanceof Error ? cause.message : String(cause))
      })
  }

  if (front.moduleSlots !== undefined || front.moduleOf !== undefined) {
    const problem = await moduleBundleProblem(appDirAbs, front, new Set(selected.map(file => toPosix(file.path))))
    if (problem !== undefined) throw new AgentAppPackError("invalid-data", problem)
  }

  if (release && uiRel !== undefined && !selected.some((f) => toPosix(f.path) === uiRel)) {
    throw new AgentAppPackError(
      "missing-ui",
      `ui.path "${uiRel}" does not exist in ${appDirAbs} — build the UI first ` +
        "(`agentproto app build <appDir>`, or `agentproto app pack --release`, which runs `ui.build`).",
    )
  }

  // Scans the on-disk files, so `.agentproto/APP.md` is read BEFORE `ui.build`
  // is stripped from the shipped copy: a refused name that only appears in
  // `ui.build` is refused even though it would not ship. Conservative on purpose.
  assertNoPackDenyViolations(
    await findPackDenyViolations({
      root: appDirAbs,
      files: selected,
      release,
      ...(input.deny !== undefined ? { deny: input.deny } : {}),
    }),
  )

  const stripBuild = rules.stripBuild ?? release

  // Stage ONLY the selected files, optionally rewrite APP.md, then hash and
  // tar what is actually staged — excluded files never reach the archive.
  const staging = await mkdtemp(join(tmpdir(), "agentapp-"))
  try {
    for (const f of selected) {
      const dest = join(staging, f.path)
      await mkdir(dirname(dest), { recursive: true })
      await copyFile(join(appDirAbs, f.path), dest)
    }

    if (stripBuild) {
      const ui = front.ui
      if (ui && typeof ui === "object" && !Array.isArray(ui) && "build" in ui) {
        // Clone: `data` is the parsed front matter of `front` (shared with
        // `parsedAppMd`), so it must not be mutated.
        const data = structuredClone(front)
        delete (data.ui as Record<string, unknown>).build
        await writeFile(join(staging, appMdRel), writeFrontMatter(parsedAppMd.content, data), "utf8")
      }
    }

    const files: BundleFile[] = []
    for (const f of selected) {
      files.push({ path: f.path, size: (await stat(join(staging, f.path))).size })
    }
    const fileCount = files.length
    const totalSize = files.reduce((sum, f) => sum + f.size, 0)
    const sha256 = await aggregateSha256(
      staging,
      files.map((f) => f.path),
    )

    const manifest: AgentAppManifest = {
      format: AGENTAPP_FORMAT,
      id: meta.id,
      ...(meta.name !== undefined ? { name: meta.name } : {}),
      version: meta.version,
      ...(meta.description !== undefined ? { description: meta.description } : {}),
      agents: meta.agents,
      workflows: meta.workflows,
      ...(meta.ui !== undefined ? { ui: meta.ui } : {}),
      files: files.map((f) => f.path),
      fileCount,
      totalSize,
      sha256,
      createdAt: new Date().toISOString(),
      agentprotoVersion: ">=0.1.0",
    }

    await writeFile(join(staging, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8")
    // Offline-deterministic archive: pass the entry list explicitly (sorted) so
    // the archive order is reproducible without GNU-only `--sort=name`, which
    // BSD/macOS tar rejects. Dotfiles (`.agentproto`) are included by readdir.
    const entries = (await readdir(staging)).sort()
    const packCode = await runTar(["-czf", outAbs, ...entries], { cwd: staging })
    if (packCode !== 0) {
      throw new AgentAppPackError("tar-failed", `tar failed with exit code ${packCode}`)
    }
    return { file: outAbs, manifest }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

/** A manifest `files` entry that could read or write outside the bundle root. */
function isUnsafeBundlePath(p: string): boolean {
  if (p === "" || isAbsolute(p)) return true
  return p.split(/[\\/]/).includes("..")
}

/** macOS `tar` stores extended attributes as `._<name>` next to the file; other
 *  systems extract them as plain files. They are not part of the app. */
const isMacMetadata = (path: string): boolean => basename(path).startsWith("._")

/** One spelling per file name, whichever way a file system composes accents. */
const samePath = (path: string): string => normalize(path).normalize("NFC")

/** Refuse two files that are one name written differently: some file systems
 *  would keep only one of them, so `unpackApp` opens no such bundle. */
export function assertDistinctNames(paths: readonly string[]): void {
  const seen = new Set<string>()
  for (const path of paths) {
    const same = samePath(path)
    if (seen.has(same)) {
      throw new AgentAppPackError("duplicate-name", `the app holds two files with the same name, written differently: ${JSON.stringify(path)}. Rename one of them.`)
    }
    seen.add(same)
  }
}

/**
 * Check that the tree extracted at `root` (its manifest.json aside) holds the
 * files `listed` and nothing else: the digest only covers those. A directory is
 * never listed, so one that holds no listed file is refused (`packApp` makes
 * none). An unlisted macOS metadata file is deleted instead of refused.
 */
export async function assertOnlyListedFiles(root: string, listed: readonly string[]): Promise<void> {
  const expected = new Set(listed.map(samePath))
  if (expected.size !== listed.length) {
    throw new AgentAppPackError("malformed-manifest", "manifest.json lists the same file twice.")
  }
  const found = new Set<string>()
  let strayDir: string | undefined
  async function walk(relDir: string): Promise<void> {
    for (const entry of await readdir(join(root, relDir), { withFileTypes: true })) {
      const rel = join(relDir, entry.name)
      if (rel === "manifest.json") continue
      if (entry.isDirectory()) {
        const before = found.size
        await walk(rel)
        if (found.size === before) strayDir ??= rel
        continue
      }
      if (!entry.isFile()) {
        throw new AgentAppPackError("unsafe-path", `the bundle holds a link or a special file: ${JSON.stringify(rel)}.`)
      }
      const path = samePath(rel)
      if (!expected.has(path) && isMacMetadata(rel)) {
        await rm(join(root, rel))
      } else if (!expected.has(path)) {
        throw new AgentAppPackError("unlisted-file", `the bundle holds a file its manifest.json does not list: ${JSON.stringify(rel)}.`)
      } else if (found.has(path)) {
        // Only on a file system that keeps both spellings of an accented name.
        throw new AgentAppPackError("malformed-manifest", `the bundle holds two files with the same name, written differently: ${JSON.stringify(rel)}.`)
      } else {
        found.add(path)
      }
    }
  }
  await walk("")
  const missing = listed.find((f) => !found.has(samePath(f)))
  if (missing !== undefined) {
    throw new AgentAppPackError("malformed-manifest", `manifest.json lists a file the bundle does not hold: ${JSON.stringify(missing)}.`)
  }
  // After the missing files: the lack of a listed file is what emptied its directory.
  if (strayDir !== undefined) {
    throw new AgentAppPackError("unlisted-file", `the bundle holds a directory with no file its manifest.json lists: ${JSON.stringify(strayDir)}.`)
  }
}

/** The digest covers APP.md, not manifest.json: what the manifest says of the
 *  app must be what APP.md says, read the way `packApp` reads it. */
async function assertManifestDescribesApp(root: string, manifest: AgentAppManifest): Promise<void> {
  const appMd = join(root, ".agentproto", "APP.md")
  if (!(await pathExists(appMd))) throw new AgentAppPackError("not-an-app", "the bundle holds no .agentproto/APP.md.")
  const { id, version } = extractMeta(readFrontMatter(await readFile(appMd, "utf8")).data as Record<string, unknown>)
  if (id !== manifest.id || version !== manifest.version) {
    throw new AgentAppPackError(
      "manifest-mismatch",
      `manifest.json describes ${JSON.stringify(manifest.id)} ${manifest.version}, but APP.md is ${JSON.stringify(id)} ${version}.`,
    )
  }
}

/**
 * Extract a `.agentapp`, verify its file list, format and aggregate SHA-256,
 * check that its manifest describes the app it holds, and restore the
 * app folder (without `manifest.json`) into `dest`. Without `dest`, restores
 * into `<safeId>-<version>` in the cwd. A failed verification leaves `dest`
 * untouched (nothing is created).
 */
export async function unpackApp(input: {
  file: string
  dest?: string
}): Promise<{ dir: string; manifest: AgentAppManifest }> {
  const bundleAbs = resolve(input.file)
  if (!(await pathExists(bundleAbs))) {
    throw new AgentAppPackError("bundle-not-found", `bundle not found: ${bundleAbs}`)
  }

  const temp = await mkdtemp(join(tmpdir(), "agentapp-"))
  try {
    const unpackCode = await runTar(["-xzf", bundleAbs, "-C", temp])
    if (unpackCode !== 0) {
      throw new AgentAppPackError("tar-failed", `tar failed with exit code ${unpackCode}`)
    }

    const manifestPath = join(temp, "manifest.json")
    if (!(await pathExists(manifestPath))) {
      throw new AgentAppPackError(
        "missing-manifest",
        `${bundleAbs} is not a valid .agentapp (missing manifest.json).`,
      )
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(manifestPath, "utf8"))
    } catch {
      throw new AgentAppPackError("malformed-manifest", `${bundleAbs} has a malformed manifest.json.`)
    }
    if (!isManifest(parsed)) {
      throw new AgentAppPackError("malformed-manifest", `${bundleAbs} has a malformed manifest.json.`)
    }
    const manifest = parsed

    if (manifest.format !== AGENTAPP_FORMAT) {
      throw new AgentAppPackError(
        "unsupported-format",
        `unsupported bundle format '${manifest.format}' (expected ${AGENTAPP_FORMAT}).`,
      )
    }

    const unsafe = manifest.files.find((f) => typeof f !== "string" || isUnsafeBundlePath(f))
    if (unsafe !== undefined) {
      throw new AgentAppPackError(
        "unsafe-path",
        `manifest.json lists a path outside the bundle root: ${JSON.stringify(unsafe)}.`,
      )
    }

    await assertOnlyListedFiles(temp, manifest.files)

    const actual = await aggregateSha256(temp, manifest.files)
    if (actual !== manifest.sha256) {
      throw new AgentAppPackError(
        "digest-mismatch",
        `SHA-256 mismatch (expected ${manifest.sha256}, got ${actual}). Bundle is corrupted.`,
      )
    }

    await assertManifestDescribesApp(temp, manifest)

    const outDir =
      input.dest !== undefined
        ? resolve(input.dest)
        : resolve(process.cwd(), `${safeId(manifest.id)}-${manifest.version}`)
    // Drop the bundle artifact before moving the app contents over.
    await rm(manifestPath, { force: true })
    await mkdir(outDir, { recursive: true })
    await cp(temp, outDir, { recursive: true })

    return { dir: outDir, manifest }
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
