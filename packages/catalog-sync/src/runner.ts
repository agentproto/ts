import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import type {
  CatalogGenerator,
  CatalogSource,
  GeneratedFiles,
  GeneratorContext,
} from "./types.js"
import { sanitizeSource } from "./types.js"
import { appendChangelog, diffModelIds, type GeneratorChangelogEntry } from "./changelog.js"
import { todayIso } from "./added-at.js"

const __dirname = dirname(fileURLToPath(import.meta.url))

/**
 * The catalog-sync package directory. Resolves the same way whether the
 * module is loaded from `src/` (vitest, type-checking) or `dist/` (built) —
 * both sit one level below the package root, so walking up one directory
 * from this file lands on `packages/catalog-sync/`.
 */
function catalogSyncDir(): string {
  return resolve(__dirname, "..")
}

/** Absolute path to a committed/pinned source snapshot. */
function snapshotPath(id: string): string {
  return join(catalogSyncDir(), "snapshots", `${id}.json`)
}

/**
 * The monorepo root. Resolved by walking up from the catalog-sync package
 * until `pnpm-workspace.yaml` is found. Generated-file paths in
 * {@link GeneratedFiles} are repo-relative and are resolved against this.
 */
function repoRoot(): string {
  let dir = catalogSyncDir()
  for (let i = 0; i < 12; i++) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  // Fallback: catalog-sync lives at <root>/packages/catalog-sync.
  return dirname(dirname(catalogSyncDir()))
}

/** Reads an existing file as UTF-8, or returns undefined when absent. */
function readIfExists(absPath: string): string | undefined {
  if (!existsSync(absPath)) return undefined
  return readFileSync(absPath, "utf8")
}

/**
 * Resolve `env:VAR_NAME` tokens inside header values from `process.env`.
 * Returns the materialized headers plus the names of any referenced env vars
 * that are unset — the caller uses `missing` to decide whether the source can
 * be refreshed (we never fetch an authed endpoint without its key).
 */
function resolveHeaders(headers?: Record<string, string>): {
  headers: Record<string, string>
  missing: string[]
} {
  const out: Record<string, string> = {}
  const missing: string[] = []
  if (!headers) return { headers: out, missing }
  for (const [key, value] of Object.entries(headers)) {
    out[key] = value.replace(/env:([A-Z0-9_]+)/g, (_match, name: string) => {
      const v = process.env[name]
      if (v === undefined || v === "") {
        missing.push(name)
        return ""
      }
      return v
    })
  }
  return { headers: out, missing }
}

/** Repo-relative path of the human-readable model-add/remove log (see `changelog.ts`). */
export const CATALOG_CHANGELOG_PATH = "packages/model-catalog/CATALOG-CHANGELOG.md"

/** Generated files whose top-level id keys are worth diffing for the changelog. */
function isChangelogEligible(relPath: string): boolean {
  if (!relPath.endsWith(".generated.ts")) return false
  // The catalog-sync/generated/ dir is gitignored scratch output: on every
  // fresh run (the weekly Action) the file isn't on disk, so `existing` is
  // undefined and the id diff reports the whole roster as "Added" — one
  // identical changelog section per sync. Only tracked outputs (the consumed
  // model-catalog artifacts) carry a meaningful before/after diff.
  if (relPath.startsWith("packages/catalog-sync/generated/")) return false
  return true
}

export interface RunGeneratorsOptions {
  /** When true, missing snapshots are fetched from their pinned `url`. */
  refresh: boolean
  /** When true, generated files are written to disk at their repo-relative path. */
  write: boolean
}

export interface RunGeneratorsResult {
  files: GeneratedFiles
  /** Repo-relative paths whose generated content differs from what is on disk. */
  changed: string[]
}

/**
 * Runs each generator, gathering its emitted files, then (optionally) writes
 * them. `changed` is ALWAYS computed — it is the diff of generated content
 * vs disk — so `--check` (write=false) can surface drift without mutating
 * anything. Writes only happen when `write=true` AND a path differs.
 *
 * Also appends `CATALOG_CHANGELOG_PATH` (see `changelog.ts`) when this run's
 * per-generator diffs add or remove any model id — folded into the same
 * `files`/`changed` bookkeeping as every other generated file, so `--check`
 * catches an un-committed changelog entry too.
 */
export async function runGenerators(
  gens: CatalogGenerator[],
  opts: RunGeneratorsOptions
): Promise<RunGeneratorsResult> {
  const files: GeneratedFiles = {}
  const pathToGenerator: Record<string, string> = {}

  for (const gen of gens) {
    const ctx: GeneratorContext = {
      refresh: opts.refresh,
      async fetchSource(src: CatalogSource): Promise<unknown> {
        const path = snapshotPath(src.id)
        const existing = readIfExists(path)

        // Offline path (default): reuse the committed snapshot; error if none.
        if (!opts.refresh) {
          if (existing !== undefined) return sanitizeSource(src, JSON.parse(existing))
          throw new Error(
            `catalog-sync: no committed snapshot for source "${src.id}" ` +
              `(${path}), and --refresh is not set. Run ` +
              `\`catalog-sync generate --refresh\` to fetch ${src.url}.`
          )
        }

        // --refresh: force a live re-fetch (do NOT short-circuit on an existing
        // snapshot — refreshing is the whole point). Auth headers may embed
        // `env:VAR` tokens; if a referenced var is unset we can't authenticate,
        // so reuse the committed snapshot rather than fetch unauthenticated.
        const { headers, missing } = resolveHeaders(src.headers)
        if (missing.length > 0) {
          if (existing !== undefined) {
            process.stderr.write(
              `catalog-sync: skipping refresh of "${src.id}" — missing env ` +
                `${missing.join(", ")}; reusing committed snapshot.\n`
            )
            return sanitizeSource(src, JSON.parse(existing))
          }
          throw new Error(
            `catalog-sync: cannot refresh "${src.id}" — missing env ` +
              `${missing.join(", ")} and no committed snapshot.`
          )
        }
        const res = await fetch(src.url, {
          method: src.method ?? "GET",
          headers,
          ...(src.body !== undefined
            ? { body: JSON.stringify(src.body) }
            : {}),
        })
        if (!res.ok) {
          // A failing endpoint (e.g. xAI 403 on exhausted credits) must not
          // crash the whole multi-provider run when a committed snapshot
          // exists — degrade to offline, like the missing-env branch above.
          if (existing !== undefined) {
            process.stderr.write(
              `catalog-sync: skipping refresh of "${src.id}" — fetch ${src.url} ` +
                `failed: ${res.status} ${res.statusText}; reusing committed snapshot.\n`
            )
            return sanitizeSource(src, JSON.parse(existing))
          }
          throw new Error(
            `catalog-sync: fetch ${src.url} failed: ${res.status} ${res.statusText}`
          )
        }
        const text = await res.text()
        const parsed: unknown = sanitizeSource(src, JSON.parse(text))
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`, "utf8")
        return parsed
      },
    }

    const out = await gen.generate(ctx)
    for (const [path, content] of Object.entries(out)) {
      files[path] = content
      pathToGenerator[path] = gen.name
    }
  }

  const root = repoRoot()
  const changed: string[] = []
  const changelogEntries: GeneratorChangelogEntry[] = []
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(root, relPath)
    const existing = readIfExists(abs)
    if (existing !== content) {
      changed.push(relPath)
      if (opts.write) {
        mkdirSync(dirname(abs), { recursive: true })
        writeFileSync(abs, content, "utf8")
      }
    }
    if (isChangelogEligible(relPath)) {
      const { added, removed } = diffModelIds(existing, content)
      if (added.length > 0 || removed.length > 0) {
        changelogEntries.push({ generator: pathToGenerator[relPath] ?? relPath, added, removed })
      }
    }
  }

  // CATALOG-CHANGELOG.md: appended (never touched when there's nothing to
  // report) from the per-generator id diffs gathered above. Goes through the
  // same changed/write bookkeeping as any other generated file.
  const changelogAbs = join(root, CATALOG_CHANGELOG_PATH)
  const changelogExisting = readIfExists(changelogAbs)
  const newChangelog = appendChangelog(changelogExisting, todayIso(), changelogEntries)
  if (newChangelog !== undefined) {
    files[CATALOG_CHANGELOG_PATH] = newChangelog
    changed.push(CATALOG_CHANGELOG_PATH)
    if (opts.write) {
      mkdirSync(dirname(changelogAbs), { recursive: true })
      writeFileSync(changelogAbs, newChangelog, "utf8")
    }
  }

  return { files, changed }
}
