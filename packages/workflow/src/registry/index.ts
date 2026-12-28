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
 * reported in the winner's `shadowed`. Two valid entries of different roots of
 * the same scope with the same id make the bare id ambiguous. Inside one
 * scope and owner the first entry to claim an id keeps it; a later one is
 * returned as an `error` entry named after its folder, and an entry in error
 * never wins a bare id over a valid one.
 *
 * Qualified refs: `ws:<slug>/<id>`, `app:<appId>/<id>`, `created:<id>`.
 * Folder-derived ids (error and duplicate entries) can contain characters the
 * ref grammar rejects or collide with a ref already claimed. They stay listed
 * as `error` entries with `addressable: false` and no `ref`, so a registry
 * never exposes a ref that `resolveWorkflow` would reject.
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, join, sep } from "node:path"
import { parseWorkflowManifest } from "../manifest/index.js"

export type WorkflowScope = "workspace" | "app" | "created"

const SCOPE_RANK: Record<WorkflowScope, number> = { workspace: 0, app: 1, created: 2 }

export interface WorkflowScopeRoot {
  scope: WorkflowScope
  /** Folder holding one sub-folder per workflow. A missing folder is skipped. */
  dir?: string
  /** Absolute WORKFLOW.md paths an owner declares one by one (an installed app's
   *  `workflows`), used instead of `dir`. They may live anywhere, so no folder
   *  containment applies; the owner vouches for them. */
  files?: readonly string[]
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
  /** Qualified ref (`ws:…`, `app:…`, `created:…`), unique in the registry. Absent when the entry is not addressable. */
  ref?: string
  /** False for a folder-derived entry whose ref would be invalid (characters the ref grammar rejects) or already taken;
   *  it stays listed with `status: "error"` but no `ref`, and `resolveWorkflow` never returns it. */
  addressable: boolean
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

/** The ref grammar `resolveWorkflow` accepts for a qualified ref. */
const QUALIFIED_REF = /^(?:(?:ws|app):[^/:#]+\/[^/:#]+|created:[^/:#]+)$/

function isValidId(id: string): boolean {
  return id.length > 0 && !/[/:#]/.test(id)
}

function isValidRef(ref: string): boolean {
  return QUALIFIED_REF.test(ref)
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
  const found: Array<{ def: WorkflowDefinition; order: number; real: string; folder: string }> = []
  let order = 0

  for (const root of roots) {
    let realRoot: string | undefined
    let candidates: Array<{ file: string; fallbackId: string }> = []
    if (root.files) {
      candidates = root.files.slice(0, maxEntries).map(file => ({ file, fallbackId: basename(dirname(file)) }))
    } else if (root.dir) {
      try {
        realRoot = realpathSync(root.dir)
        const dir = root.dir
        candidates = readdirSync(dir)
          .sort()
          .slice(0, maxEntries)
          .map(name => ({ file: join(dir, name, "WORKFLOW.md"), fallbackId: name }))
      } catch {
        continue
      }
    }
    for (const { file, fallbackId } of candidates) {
      if (!existsSync(file)) continue
      let real: string
      try {
        real = realpathSync(file)
        // A symlink that leaves the root is ignored, not followed.
        if (realRoot !== undefined && !isInside(realRoot, real)) continue
        if (!statSync(real).isFile()) continue
      } catch {
        continue
      }
      const base = { scope: root.scope, ...(root.owner !== undefined ? { owner: root.owner } : {}), path: file, addressable: false, shadowed: [] as WorkflowShadow[] }
      let def: WorkflowDefinition
      try {
        if (statSync(real).size > maxBytes) throw new Error(`WORKFLOW.md is larger than ${maxBytes} bytes`)
        const { frontmatter } = parseWorkflowManifest(readFileSync(real, "utf8"))
        const id = frontmatter.id
        def = {
          ...base,
          id,
          status: "ok",
          name: frontmatter.name,
          description: frontmatter.description,
          version: frontmatter.version,
        }
      } catch (e) {
        def = {
          ...base,
          id: fallbackId,
          status: "error",
          error: e instanceof Error ? e.message : String(e),
        }
      }
      found.push({ def, order: order++, real, folder: fallbackId })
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
  // Refs stay unique: the first entry to claim an id keeps it, a later one with the same
  // id becomes an error entry named after its folder. A folder-derived id the ref grammar
  // rejects, or whose ref is already taken, is listed with addressable: false and no ref.
  const used = new Set<string>()
  const claim = (k: (typeof kept)[number], firstPath?: string) => {
    const d = k.def
    if (firstPath !== undefined) {
      d.status = "error"
      d.error = `id '${d.id}' is already defined by ${firstPath}`
      delete d.name
      delete d.description
      delete d.version
      d.id = k.folder
    }
    d.addressable = false
    delete d.ref
    if (!isValidId(d.id)) return
    const ref = qualifiedRef(d.scope, d.owner, d.id)
    if (!isValidRef(ref) || used.has(ref)) return
    d.ref = ref
    d.addressable = true
    used.add(ref)
  }
  const claimedBy = new Map<string, string>()
  const late: typeof kept = []
  for (const k of kept) {
    if (k.def.status !== "ok") {
      late.push(k)
      continue
    }
    const key = qualifiedRef(k.def.scope, k.def.owner, k.def.id)
    const first = claimedBy.get(key)
    if (first !== undefined) late.push(Object.assign(k, { dupOf: first }))
    else {
      claimedBy.set(key, k.def.path)
      claim(k)
    }
  }
  for (const k of late) claim(k, (k as { dupOf?: string }).dupOf)
  const definitions = kept.map(k => k.def)
  const addressable = definitions.filter(d => d.addressable && d.ref !== undefined)

  // A lower-precedence entry is shadowed only by a winner that resolves as a bare id (unique at its rank).
  const byId = new Map<string, WorkflowDefinition[]>()
  for (const d of addressable) byId.set(d.id, [...(byId.get(d.id) ?? []), d])
  for (const all of byId.values()) {
    const group = bareCandidates(all)
    const best = Math.min(...group.map(d => SCOPE_RANK[d.scope]))
    const top = group.filter(d => SCOPE_RANK[d.scope] === best)
    if (top.length !== 1) continue
    for (const d of group) {
      if (SCOPE_RANK[d.scope] > best && d.ref !== undefined) {
        top[0]!.shadowed.push({ ref: d.ref, scope: d.scope, ...(d.owner !== undefined ? { owner: d.owner } : {}) })
      }
    }
  }
  return { definitions }
}

/** Valid entries compete for a bare id; entries in error only when no valid one has it. */
function bareCandidates(sameId: readonly WorkflowDefinition[]): WorkflowDefinition[] {
  const ok = sameId.filter(d => d.status === "ok")
  return ok.length > 0 ? ok : [...sameId]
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

  const addressable = registry.definitions.filter(d => d.addressable && d.ref !== undefined)
  if (/^(ws|app|created):/.test(trimmed)) {
    if (!isValidRef(trimmed)) return fail("invalid_ref")
    const hit = addressable.filter(d => d.ref === trimmed)
    if (hit.length === 1) return { ok: true, definition: hit[0]! }
    return hit.length > 1 ? fail("ambiguous", hit.map(d => d.ref!)) : fail("not_found")
  }
  if (/[/:#]/.test(trimmed)) return fail("invalid_ref")

  const all = addressable.filter(d => d.id === trimmed)
  if (all.length === 0) return fail("not_found")
  const sameId = bareCandidates(all)
  const bestRank = Math.min(...sameId.map(d => SCOPE_RANK[d.scope]))
  const best = sameId.filter(d => SCOPE_RANK[d.scope] === bestRank)
  if (best.length === 1) return { ok: true, definition: best[0]! }
  return fail("ambiguous", best.map(d => d.ref!))
}
