/**
 * The third routine source: the `routines` an agent card declares (AIP-42
 * AGENT.md), read once for every card the shared walk (`walkAgentCards`) finds,
 * workspace cards and app cards alike.
 *
 * Entry shapes (the agent schema does not validate them, so they are checked
 * here): a file path or a folder holding a `ROUTINE.md` (a `./` path starts at
 * the card's folder, any other relative path at the root of the card's origin:
 * the workspace, or the app's folder; neither may leave it), an inline routine
 * (`inline`, `id` mandatory, `schema` and `description` filled when absent),
 * and a registry reference, reported as `routine_ref_unresolvable`. A `ref`
 * that starts with `./` is a path, read as `file` is (same confinement).
 *
 * Routines are named `agent:<cardKey>/<routineId>` and owned by
 * `agent:<cardKey>`. Reading only lists them: consent (switching one on) lives in `agent-routine-consent.ts`.
 * The `routines` of a card are exactly what the card loader returns (an
 * `extends` parent's routines are not merged in).
 *
 * Only the walk's winning cards are read. An app card shadowed by a workspace
 * card with the same bare agent id is not: the workspace card overrides that
 * agent, and reading both would fire the override and the original. (The `on`
 * scanner still reads shadowed app cards, only to keep its earlier behaviour:
 * the card walk change allowed none. Agent routines are new, so they follow the
 * override rule.)
 */

import { readFrontMatter } from "@agentproto/manifest/front-matter"
import { readFile, realpath, stat } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { loadAgent } from "@agentproto/agent"
import { parseRoutineManifest, routineFrontmatterSchema, type RoutineFrontmatter } from "@agentproto/routine"
import { agentOwner } from "../automation/routine-owners/owner-state.js"
import { walkAgentCards, type AgentCardApp } from "./agent-card-walk.js"

/** An installed app as the routine source needs it: its card list plus where it lives. */
export interface AgentRoutineApp extends AgentCardApp {
  readonly appDir: string
  /** Workflows the app bundles: a bare workflow `ref` of its routines resolves to one of them. */
  readonly workflows: readonly { readonly id: string; readonly path: string }[]
}

export interface AgentRoutineEntry {
  /** Daemon-side routine name `agent:<cardKey>/<routineId>`. */
  readonly name: string
  /** `agent:<cardKey>`, kept as is, never re-derived from the name. */
  readonly owner: string
  readonly cardKey: string
  readonly agentId: string
  readonly appId?: string
  /** The ROUTINE.md file, or the card's AGENT.md for an inline routine. */
  readonly file: string
  readonly frontmatter: RoutineFrontmatter
  /** Where relative workflow paths start: the workspace, or the app's folder. */
  readonly root: string
  readonly bundledWorkflows?: readonly { readonly id: string; readonly path: string }[]
}

export interface AgentRoutineRead {
  readonly entries: readonly AgentRoutineEntry[]
  /** Failed declarations whose full names could be identified. */
  readonly invalidEntries: ReadonlyMap<string, string>
  readonly errors: ReadonlyArray<{ file: string; error: string }>
  /** Owners whose card (or one of its routine files) could not be read: their jobs are kept. */
  readonly unreadable: ReadonlySet<string>
  /** The app list could not be read: app cards were not seen, so no `agent:app/` owner may be pruned. */
  readonly appAgentsUnreadable: boolean
  /** A card could not be read and its owner is unknown (never read before): ownerless jobs are kept. */
  readonly unknownUnreadable: boolean
  /** The walk itself failed: every agent owner is unreadable this pass. */
  readonly walkFailed: boolean
  /** card path -> owner after this read: persist it, and hand it back through `read.knownCardOwners` after a restart. */
  readonly cardOwners: ReadonlyMap<string, string>
}

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const isMissing = (err: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")
const inside = (base: string, target: string): boolean => {
  const rel = relative(base, target)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** Thrown for an entry that is invalid (its routine gets no cron), as opposed to one that could not be read. */
class EntryError extends Error {}

type EntrySpec = { ref?: unknown; file?: unknown; inline?: unknown }

/** An entry of `routines` or `workflows` as an object: a bare string is a `file` (a `ref` when it starts with `@`), and a `ref` starting with `./` is a path, read as `file`. */
function entrySpec(item: unknown): EntrySpec | undefined {
  const spec: EntrySpec | undefined =
    typeof item === "string" ? (item.startsWith("@") ? { ref: item } : { file: item }) : item && typeof item === "object" ? (item as EntrySpec) : undefined
  return spec && (spec.file === undefined || spec.file === "") && typeof spec.ref === "string" && spec.ref.startsWith("./") ? { ...spec, file: spec.ref } : spec
}

async function resolveEntryFile(ref: string, cardDir: string, root: string, manifest = "ROUTINE.md"): Promise<string> {
  const what = manifest === "ROUTINE.md" ? "routine" : "workflow"
  if (isAbsolute(ref)) throw new EntryError(`${what} path '${ref}' must be relative`)
  const base = ref.startsWith("./") ? cardDir : root
  const target = resolve(base, ref)
  if (!inside(base, target)) throw new EntryError(`${what} path '${ref}' leaves ${ref.startsWith("./") ? "the card's folder" : "its root"}`)
  const where = ref.startsWith("./") ? "the card's folder" : "its root"
  try {
    const realBase = await realpath(base)
    const real = await realpath(target)
    if (!inside(realBase, real)) throw new EntryError(`${what} path '${ref}' leaves ${where}`)
    if (!(await stat(real)).isDirectory()) return real
    // A folder: the manifest inside may itself be a link out, so it is resolved and checked again.
    const file = await realpath(join(real, manifest))
    if (!inside(realBase, file)) throw new EntryError(`${what} path '${ref}' leaves ${where}`)
    return file
  } catch (err) {
    if (err instanceof EntryError) throw err
    if (isMissing(err)) throw new EntryError(`${what} path '${ref}' does not exist`)
    throw err
  }
}

/** The `workflows` a card declares, each resolved to `{ id, path }` (the `id` of its WORKFLOW.md). An entry that cannot be found is reported, never blocking the others. */
async function resolveCardWorkflows(
  raw: unknown,
  card: { key: string; path: string },
  root: string,
  report: (error: string) => void,
  markUnreadable: () => void,
): Promise<{ id: string; path: string }[]> {
  const out: { id: string; path: string }[] = []
  const list: unknown[] = Array.isArray(raw) ? raw : []
  for (const [index, item] of list.entries()) {
    const where = `agent '${card.key}' workflows[${index}]`
    try {
      const spec = entrySpec(item)
      if (!spec) throw new EntryError("entry must be a string or an object")
      if (spec.inline !== undefined) throw new EntryError("an inline workflow is not supported here (nothing on disk to run); declare a file")
      if (typeof spec.file === "string" && spec.file !== "") {
        const path = await resolveEntryFile(spec.file, dirname(card.path), root, "WORKFLOW.md")
        let source: string
        try {
          source = await readFile(path, "utf8")
        } catch (err) {
          if (isMissing(err)) throw new EntryError(`workflow file '${spec.file}' does not exist`)
          throw err // not an invalid entry: the owner's jobs are kept
        }
        let id: unknown
        try {
          id = (readFrontMatter(source).data as { id?: unknown }).id
        } catch (err) {
          throw new EntryError(`workflow file '${spec.file}' is not valid: ${msg(err)}`)
        }
        if (typeof id !== "string" || id === "") throw new EntryError(`workflow file '${spec.file}' has no id`)
        if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) throw new EntryError(`workflow id '${id}' cannot be targeted by a routine (letters, digits, '_' and '-', starting with a letter or digit)`)
        if (out.some(w => w.id === id)) throw new EntryError(`workflow id '${id}' is declared more than once; the first one is kept`)
        out.push({ id, path })
      } else if (typeof spec.ref === "string" && spec.ref !== "") {
        throw new EntryError(`routine_ref_unresolvable: workflow ref '${spec.ref}' cannot be resolved by this host (no registry)`)
      } else {
        throw new EntryError("entry has no file, ref or inline")
      }
    } catch (err) {
      report(`${where}: ${msg(err)}`)
      if (!(err instanceof EntryError)) markUnreadable()
    }
  }
  return out
}

/** Builds the reader. `read({claimedFiles})` skips a file an earlier source already declares (no double firing). */
export function createAgentRoutineReader(opts: {
  workspace: string
  apps?: () => readonly AgentRoutineApp[]
  loadAgent?: typeof loadAgent
}): (read?: { claimedFiles?: ReadonlySet<string>; knownCardOwners?: ReadonlyMap<string, string> }) => Promise<AgentRoutineRead> {
  // card path -> owner, from the last good read, so an unreadable card (known only by path) keeps its owner.
  const ownerByPath = new Map<string, string>()
  // A file declaration does not carry its routine id. Remember it while that
  // declaration is present so a later read failure can still identify it.
  const fileIdsByCard = new Map<string, Map<string, string>>()

  return async read => {
    for (const [path, owner] of read?.knownCardOwners ?? []) if (!ownerByPath.has(path)) ownerByPath.set(path, owner)
    const errors: Array<{ file: string; error: string }> = []
    const unreadable = new Set<string>()
    const invalidEntries = new Map<string, string>()
    let unknownUnreadable = false
    let apps: readonly AgentRoutineApp[] = []
    let appsFailed = false
    try {
      apps = opts.apps?.() ?? []
    } catch (err) {
      appsFailed = true
      errors.push({ file: "apps", error: `app agents not readable: ${msg(err)}` })
    }
    let walk: Awaited<ReturnType<typeof walkAgentCards>>
    try {
      walk = await walkAgentCards({ workspace: opts.workspace, apps, ...(opts.loadAgent ? { loadAgent: opts.loadAgent } : {}) })
    } catch (err) {
      errors.push({ file: join(opts.workspace, ".agents"), error: `agent cards not readable: ${msg(err)}` })
      return { entries: [], invalidEntries, errors, unreadable, unknownUnreadable: false, walkFailed: true, appAgentsUnreadable: appsFailed, cardOwners: new Map(ownerByPath) }
    }
    for (const conflict of walk.conflicts) errors.push({ file: conflict.cards[0]?.path ?? conflict.key, error: `agent '${conflict.key}': ${conflict.error}; only the first card is read` })
    for (const card of walk.unreadable) {
      if (card.state !== "unreadable") {
        ownerByPath.delete(card.path)
        continue
      }
      errors.push({ file: card.path, error: `agent card '${card.listedId}' not readable: ${card.error}` })
      const owner = ownerByPath.get(card.path)
      if (owner) unreadable.add(owner)
      else unknownUnreadable = true
    }

    const appDirs = new Map(apps.map(app => [app.appId, app]))
    const seen = new Set(walk.cards.map(card => card.path))
    for (const path of [...ownerByPath.keys()]) if (!seen.has(path) && !walk.unreadable.some(u => u.path === path) && !(appsFailed && ownerByPath.get(path)?.startsWith("agent:app/"))) ownerByPath.delete(path)

    for (const path of fileIdsByCard.keys()) if (!ownerByPath.has(path)) fileIdsByCard.delete(path)

    const claimed = new Set(read?.claimedFiles ?? [])
    const found: AgentRoutineEntry[] = []
    for (const card of walk.cards) {
      const owner = agentOwner(card.key)
      const previousFileIds = fileIdsByCard.get(card.path)
      const fileIds = new Map<string, string>()
      ownerByPath.set(card.path, owner)
      const app = card.origin.kind === "app" ? appDirs.get(card.origin.appId) : undefined
      const root = app ? app.appDir : opts.workspace
      const cardDir = dirname(card.path)
      const label = `agent '${card.key}'`
      const raw = (card.handle as { routines?: unknown }).routines
      const list: unknown[] = Array.isArray(raw) ? raw : []
      // A `workflows` entry never makes a cron: it only gives a routine of this card an id to target.
      const cardWorkflows = await resolveCardWorkflows(
        (card.handle as { workflows?: unknown }).workflows,
        card,
        root,
        error => errors.push({ file: card.path, error }),
        () => unreadable.add(owner),
      )
      const bundledWorkflows = [...cardWorkflows, ...(app?.workflows ?? []).filter(w => !cardWorkflows.some(c => c.id === w.id))]
      for (const [index, item] of list.entries()) {
        const where = `${label} routines[${index}]`
        let id: string | undefined
        let fileRef: string | undefined
        try {
          let file = card.path
          let frontmatter: RoutineFrontmatter
          const spec = entrySpec(item)
          if (!spec) throw new EntryError("entry must be a string or an object")
          if (spec.inline !== undefined) {
            const inline = spec.inline as Record<string, unknown> | null
            if (!inline || typeof inline !== "object" || typeof inline.id !== "string" || inline.id === "") {
              throw new EntryError("an inline routine needs an id")
            }
            id = inline.id
            const parsed = routineFrontmatterSchema.safeParse({
              schema: "routine/v1",
              description: `Routine ${inline.id} of agent ${card.agentId}`,
              ...inline,
            })
            if (!parsed.success) throw new EntryError(`invalid inline routine '${inline.id}': ${parsed.error.issues.map(i => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`)
            frontmatter = parsed.data
          } else if (typeof spec.file === "string" && spec.file !== "") {
            fileRef = spec.file
            id = previousFileIds?.get(fileRef)
            file = await resolveEntryFile(fileRef, cardDir, root)
            if (claimed.has(file)) {
              errors.push({ file, error: `${where}: ${file} is already declared by another source; the entry is ignored` })
              continue
            }
            let source: string
            try {
              source = await readFile(file, "utf8")
            } catch (err) {
              if (isMissing(err)) throw new EntryError(`routine file '${spec.file}' does not exist`)
              throw err
            }
            try {
              frontmatter = parseRoutineManifest(source).frontmatter
            } catch (err) {
              // Validation can fail even though the file still declares its id.
              try {
                const rawId: unknown = readFrontMatter(source).data.id
                if (typeof rawId === "string" && rawId !== "") id = rawId
              } catch {
                // Use the last id read from this declaration if the frontmatter is unreadable.
              }
              throw new EntryError(msg(err))
            }
            id = frontmatter.id
            fileIds.set(fileRef, id)
          } else if (typeof spec.ref === "string" && spec.ref !== "") {
            throw new EntryError(`routine_ref_unresolvable: ref '${spec.ref}' cannot be resolved by this host (no registry)`)
          } else {
            throw new EntryError("entry has no file, ref or inline")
          }
          if ((frontmatter.schedule as { kind?: unknown } | undefined)?.kind !== "cron") {
            const error = `${where}: routine '${frontmatter.id}' has schedule.kind '${String((frontmatter.schedule as { kind?: unknown } | undefined)?.kind)}'; only 'cron' is scheduled, the entry is ignored`
            errors.push({ file, error })
            invalidEntries.set(`${owner}/${frontmatter.id}`, error)
            continue
          }
          if (file !== card.path) claimed.add(file)
          found.push({
            name: `agent:${card.key}/${frontmatter.id}`,
            owner,
            cardKey: card.key,
            agentId: card.agentId,
            ...(card.origin.kind === "app" ? { appId: card.origin.appId } : {}),
            file,
            frontmatter,
            root,
            ...(bundledWorkflows.length > 0 ? { bundledWorkflows } : {}),
          })
        } catch (err) {
          const error = `${where}: ${msg(err)}`
          errors.push({ file: card.path, error })
          if (id !== undefined) {
            invalidEntries.set(`${owner}/${id}`, error)
            if (fileRef !== undefined) fileIds.set(fileRef, id)
          }
          if (!(err instanceof EntryError)) unreadable.add(owner)
        }
      }
      fileIdsByCard.set(card.path, fileIds)
    }

    // `/` is allowed in ids, so two different (card, routine) pairs can share a name: register neither.
    const byName = new Map<string, AgentRoutineEntry[]>()
    for (const entry of found) byName.set(entry.name, [...(byName.get(entry.name) ?? []), entry])
    const entries: AgentRoutineEntry[] = []
    for (const [name, group] of byName) {
      if (group.length === 1) entries.push(group[0]!)
      else {
        const error = `routine name '${name}' is declared more than once (${group.map(g => g.owner).join(", ")}); none of them is registered`
        invalidEntries.set(name, error)
        for (const entry of group) errors.push({ file: entry.file, error })
      }
    }
    return { entries, invalidEntries, errors, unreadable, unknownUnreadable, walkFailed: false, appAgentsUnreadable: appsFailed, cardOwners: new Map(ownerByPath) }
  }
}
