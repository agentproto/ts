/**
 * Workflow definition resolver: scans the folders that hold WORKFLOW.md
 * definitions and resolves a reference (bare id or qualified) to one of them.
 *
 * Read-only: it lists directories and reads `WORKFLOW.md` files. It never
 * imports an `entry.mjs`, never writes, and never throws on a bad entry (the
 * entry is returned with `status: "error"`).
 *
 * Layout of a scope root: `<root>/<id>/WORKFLOW.md`.
 *
 * Precedence for a bare id: `workspace` > `app` > `created`. Lower-precedence
 * duplicates stay listed (and resolvable by their qualified ref) and are
 * reported in the winner's `shadowed`. Two entries of the same scope with the
 * same id make the bare id ambiguous.
 *
 * Qualified refs: `ws:<slug>/<id>`, `app:<appId>/<id>`, `created:<id>`.
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { join, sep } from "node:path"
import { parseWorkflowManifest } from "../manifest/index.js"

export type WorkflowScope = "workspace" | "app" | "created"

const SCOPE_RANK: Record<WorkflowScope, number> = { workspace: 0, app: 1, created: 2 }

export interface WorkflowScopeRoot {
  scope: WorkflowScope
  /** Folder holding one sub-folder per workflow. A missing folder is skipped. */
  dir: string
  /** Workspace slug (`workspace`) or app id (`app`); absent for `created`. */
  owner?: string
}

export interface WorkflowShadow {
  ref: string
  scope: WorkflowScope
  owner?: string
}

export interface WorkflowDefinition {
  /** The workflow id (frontmatter `id`, else the folder name for an invalid entry). */
  id: string
  /** Always-unique-per-root qualified ref (`ws:…`, `app:…`, `created:…`). */
  ref: string
  scope: WorkflowScope
  owner?: string
  /** Absolute path of the WORKFLOW.md file. */
  path: string
  status: "ok" | "error"
  name?: string
  description?: string
  version?: string
  /** Why the entry is unusable (`status: "error"`). */
  error?: string
  /** Lower-precedence entries with the same id that this one hides for a bare ref. */
  shadowed: WorkflowShadow[]
}

export interface WorkflowRegistry {
  /** Every entry found, deduplicated by real path, in precedence then root order. */
  definitions: WorkflowDefinition[]
}

export interface ScanWorkflowScopesOptions {
  /** Max sub-folders read per root (default 500). */
  maxEntriesPerRoot?: number
  /** Max WORKFLOW.md size read, in bytes (default 1 MiB). */
  maxFileBytes?: number
}

const MAX_ENTRIES_DEFAULT = 500
const MAX_BYTES_DEFAULT = 1024 * 1024

function qualifiedRef(scope: WorkflowScope, owner: string | undefined, id: string): string {
  if (scope === "workspace") return `ws:${owner ?? ""}/${id}`
  if (scope === "app") return `app:${owner ?? ""}/${id}`
  return `created:${id}`
}

function isInside(root: string, file: string): boolean {
  return file === root || file.startsWith(root.endsWith(sep) ? root : root + sep)
}

export function scanWorkflowScopes(
  roots: readonly WorkflowScopeRoot[],
  opts: ScanWorkflowScopesOptions = {},
): WorkflowRegistry {
  const maxEntries = opts.maxEntriesPerRoot ?? MAX_ENTRIES_DEFAULT
  const maxBytes = opts.maxFileBytes ?? MAX_BYTES_DEFAULT
  const found: Array<{ def: WorkflowDefinition; order: number; real: string }> = []
  let order = 0

  for (const root of roots) {
    let realRoot: string
    let names: string[]
    try {
      realRoot = realpathSync(root.dir)
      names = readdirSync(root.dir).sort().slice(0, maxEntries)
    } catch {
      continue
    }
    for (const name of names) {
      const file = join(root.dir, name, "WORKFLOW.md")
      if (!existsSync(file)) continue
      let real: string
      try {
        real = realpathSync(file)
        // A symlink that leaves the root is ignored, not followed.
        if (!isInside(realRoot, real)) continue
        if (!statSync(real).isFile()) continue
      } catch {
        continue
      }
      const base = { scope: root.scope, ...(root.owner !== undefined ? { owner: root.owner } : {}), path: file, shadowed: [] as WorkflowShadow[] }
      let def: WorkflowDefinition
      try {
        if (statSync(real).size > maxBytes) throw new Error(`WORKFLOW.md is larger than ${maxBytes} bytes`)
        const { frontmatter } = parseWorkflowManifest(readFileSync(real, "utf8"))
        const id = frontmatter.id
        def = {
          ...base,
          id,
          ref: qualifiedRef(root.scope, root.owner, id),
          status: "ok",
          name: frontmatter.name,
          description: frontmatter.description,
          version: frontmatter.version,
        }
      } catch (e) {
        def = {
          ...base,
          id: name,
          ref: qualifiedRef(root.scope, root.owner, name),
          status: "error",
          error: e instanceof Error ? e.message : String(e),
        }
      }
      found.push({ def, order: order++, real })
    }
  }

  // Same file reached through several roots (a workspace owned by an app):
  // keep one, the app entry first, else the best-ranked one.
  const byReal = new Map<string, (typeof found)[number]>()
  for (const f of found) {
    const prev = byReal.get(f.real)
    if (!prev) {
      byReal.set(f.real, f)
      continue
    }
    const better = (a: (typeof found)[number], b: (typeof found)[number]) =>
      a.def.scope === "app" && b.def.scope !== "app" ? true : b.def.scope === "app" && a.def.scope !== "app" ? false : SCOPE_RANK[a.def.scope] < SCOPE_RANK[b.def.scope]
    if (better(f, prev)) byReal.set(f.real, f)
  }
  const kept = [...byReal.values()].sort(
    (a, b) => SCOPE_RANK[a.def.scope] - SCOPE_RANK[b.def.scope] || a.order - b.order,
  )
  const definitions = kept.map(k => k.def)

  const winners = new Map<string, WorkflowDefinition>()
  for (const d of definitions) {
    const w = winners.get(d.id)
    if (!w) winners.set(d.id, d)
    else if (SCOPE_RANK[w.scope] < SCOPE_RANK[d.scope]) {
      w.shadowed.push({ ref: d.ref, scope: d.scope, ...(d.owner !== undefined ? { owner: d.owner } : {}) })
    }
  }
  return { definitions }
}

export type ResolveWorkflowResult =
  | { ok: true; definition: WorkflowDefinition }
  | { ok: false; reason: "not_found" | "ambiguous" | "invalid_ref"; ref: string; candidates: string[] }

export function resolveWorkflow(registry: WorkflowRegistry, ref: string): ResolveWorkflowResult {
  const fail = (reason: "not_found" | "ambiguous" | "invalid_ref", candidates: string[] = []): ResolveWorkflowResult => ({
    ok: false,
    reason,
    ref,
    candidates,
  })
  const trimmed = ref.trim()
  if (!trimmed) return fail("invalid_ref")

  if (/^(ws|app|created):/.test(trimmed)) {
    const hit = registry.definitions.filter(d => d.ref === trimmed)
    if (hit.length === 1) return { ok: true, definition: hit[0]! }
    return hit.length > 1 ? fail("ambiguous", hit.map(d => d.ref)) : fail("not_found")
  }
  if (trimmed.includes("/") || trimmed.includes(":")) return fail("invalid_ref")

  const sameId = registry.definitions.filter(d => d.id === trimmed)
  if (sameId.length === 0) return fail("not_found")
  const bestRank = Math.min(...sameId.map(d => SCOPE_RANK[d.scope]))
  const best = sameId.filter(d => SCOPE_RANK[d.scope] === bestRank)
  if (best.length === 1) return { ok: true, definition: best[0]! }
  return fail("ambiguous", best.map(d => d.ref))
}
