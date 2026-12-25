/**
 * AIP-72 section 8 store operations as daemon MCP tools: `memory_search`,
 * `memory_list`, `memory_read`, `memory_write`, `memory_supersede`,
 * `memory_archive`, `memory_dismiss`; plus `memory_recall` (`recall-tool.ts`).
 * An item with `recall` has a stricter write rule
 * (`owner-recall.ts`).
 *
 * Write policy (rule 21): anyone may propose; a commit, a supersede, an
 * archive and a dismiss need a caller the daemon treats as the operator or
 * a supervisor. The caller is the one every other gateway tool resolves:
 * no `?callerSessionId=` is the operator bearer (the same split as the MCP
 * events principal, `daemonBearerPrincipal()` vs `sessionPrincipal()`),
 * and a session caller is judged by the spawn role the daemon recorded on
 * its descriptor (`meta.role`, `session-spawn.ts`) against the built-in
 * role lattice (`role.ts`): level at least the supervisor's. A session with
 * no recorded role (spawned before the role was recorded, or an external
 * client) or a pack-carried role only proposes. A session whose agent sets
 * AIP-42 `memory.enabled: false` (`meta.memory: "disabled"`) writes
 * nothing, not even a proposal; it can still read.
 *
 * This is a write policy, not an authentication boundary: the caller id is
 * the same loopback identity claim every gateway tool trusts, so a local
 * process that omits `?callerSessionId=` is the operator.
 *
 * Node scope (AIP-34, AIP-72 section 10): every store operation is made with
 * the `MemoryScope` of the CALLER session, derived from that session's ground
 * (`deps.callerScope`, never from server config), so the store filters before
 * pagination and snippets. A host call has no scope. A caller that cannot be
 * identified is refused (`caller_refused`), never served unscoped.
 *
 * The store's typed failures come back as structured tool errors
 * (`{ error, message, ... }`), never a bare message.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { registerBuiltinTool } from "@agentproto/mcp-server"
import { paginated, type McpTextResult, type ToolTransformer } from "@agentproto/tool"
import {
  MEMORY_STATUSES,
  MEMORY_TYPES,
  MemoryConflictError,
  MemoryNotFoundError,
  MemorySlugTakenError,
  MemoryTransitionError,
  MemoryValidationError,
  memoryStatus,
  type MemoryDocument,
  type MemoryRecord,
  type MemoryScope,
  type MemoryStore,
} from "@agentproto/memory"
import { assertOwnerRecallWrite, OwnerRecallError } from "./owner-recall.js"
import {
  journalRecall,
  NO_RECALL_COUNTS,
  registerMemoryRecallTool,
  storeRecallStats,
} from "./recall-tool.js"
import { CallerRefusedError, memoryScopeOf, type CallerScope } from "../permissions/caller-scope.js"
import { SUPERVISOR_ROLE, mergeRoleRegistry } from "../orchestration/role.js"

export type MemoryCaller =
  | { kind: "operator" }
  | {
      kind: "session"
      id: string
      role?: string
      memoryDisabled?: true
      /** The anchors the spawn recorded, which scope `memory_recall`. */
      anchors?: string[]
    }

/** Who is calling: the operator when the connection names no session,
 *  otherwise that session with the role recorded at its spawn. */
export function resolveMemoryCaller(
  callerSessionId: string | undefined,
  metaOf: (id: string) => Record<string, string> | undefined,
): MemoryCaller {
  if (!callerSessionId) return { kind: "operator" }
  const meta = metaOf(callerSessionId)
  const anchors = (meta?.memoryRecallAnchors ?? meta?.memoryAnchors)?.split(",").filter(Boolean)
  return {
    kind: "session",
    id: callerSessionId,
    ...(meta?.role ? { role: meta.role } : {}),
    ...(meta?.memory === "disabled" ? { memoryDisabled: true as const } : {}),
    ...(anchors && anchors.length > 0 ? { anchors } : {}),
  }
}

/** The commit gate: the operator, or a session whose recorded role sits at
 *  the supervisor's level or above in the built-in role lattice. */
export function memoryCommitAllowed(caller: MemoryCaller): boolean {
  if (caller.kind === "operator") return true
  if (caller.role === undefined) return false
  const role = mergeRoleRegistry()[caller.role]
  return role !== undefined && role.level >= SUPERVISOR_ROLE.level
}

export interface MemoryToolsDeps {
  /** The store this caller reads and writes. */
  store: () => MemoryStore
  caller: MemoryCaller
  /** Who the node scope is derived for. Missing or refused: every tool refuses. */
  callerScope?: CallerScope
}

class CommitNotAllowedError extends Error {
  constructor(op: string, caller: MemoryCaller) {
    super(
      `${op} needs the operator or a supervisor; ` +
        (caller.kind === "session"
          ? `session '${caller.id}' has role '${caller.role ?? "unknown"}'.`
          : "this caller is neither.") +
        ' Use memory_write with mode: "propose" instead; an operator or supervisor commits proposals.',
    )
    this.name = "CommitNotAllowedError"
  }
}

/** AIP-42: an agent with `memory.enabled: false` MUST NOT write any memory item. */
class MemoryDisabledError extends Error {
  constructor(op: string) {
    super(`${op}: this session's agent sets memory.enabled: false (AIP-42), so it writes no memory.`)
    this.name = "MemoryDisabledError"
  }
}

function text(payload: unknown, isError = false): McpTextResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  }
}

/** The structured error payload for one failure. */
export function memoryToolError(err: unknown): Record<string, unknown> {
  if (err instanceof CallerRefusedError) return { error: "caller_refused", message: err.message }
  if (err instanceof CommitNotAllowedError) return { error: "commit_not_allowed", message: err.message }
  if (err instanceof OwnerRecallError) return { error: "owner_recall", message: err.message }
  if (err instanceof MemoryDisabledError) return { error: "memory_disabled", message: err.message }
  if (err instanceof MemoryConflictError) {
    return {
      error: "conflict",
      message: err.message,
      id: err.id,
      ...(err.expected !== undefined ? { expectedRevision: err.expected } : {}),
      ...(err.actual !== undefined ? { actualRevision: err.actual } : {}),
    }
  }
  if (err instanceof MemoryNotFoundError) {
    return { error: "not_found", message: err.message, what: err.what, id: err.id }
  }
  if (err instanceof MemoryTransitionError) {
    return { error: "invalid_transition", message: err.message, id: err.id, from: err.from, to: err.to }
  }
  if (err instanceof MemorySlugTakenError) {
    return { error: "slug_taken", message: err.message, slug: err.slug, holder: err.holder }
  }
  if (err instanceof MemoryValidationError) {
    return { error: "validation", message: err.message, field: err.field, issues: err.issues }
  }
  return { error: "internal", message: err instanceof Error ? err.message : String(err) }
}

/** Outermost transformer: any thrown failure becomes a structured tool error. */
function memoryErrors(): ToolTransformer<unknown, unknown, McpTextResult> {
  return {
    name: "memoryErrors",
    wrapHandler: handler => async input => {
      try {
        return (await handler(input)) as McpTextResult
      } catch (err) {
        return text(memoryToolError(err), true)
      }
    },
  }
}

/** A memory/v1 item as a tool argument: frontmatter fields plus `body`.
 *  The store validates it (rule 13) and names the offending field. */
const itemSchema = z
  .object({ body: z.string().optional().describe("Markdown body. Default empty.") })
  .passthrough()
  .describe(
    "A memory/v1 item: frontmatter fields (schema, slug, kind, type, title, updated_at, id, " +
      "description, tags, polarity, lifetime, status, provenance, ...) plus `body`.",
  )

function toDocument(item: z.infer<typeof itemSchema>): MemoryDocument {
  return { ...(item as Record<string, unknown>), body: item.body ?? "" } as MemoryDocument
}

const typeFilter = z
  .union([z.enum(MEMORY_TYPES), z.array(z.enum(MEMORY_TYPES))])
  .optional()
  .describe("Only these types (user, feedback, project, reference).")

function compactRecord(record: MemoryRecord) {
  const { item } = record
  return {
    id: item.id,
    type: item.type ?? item.kind,
    ...(item.slug !== undefined ? { slug: item.slug } : {}),
    title: item.title ?? item.name,
    status: memoryStatus(item),
    ...(item.tags !== undefined ? { tags: item.tags } : {}),
    ...(item.updated_at !== undefined ? { updated_at: item.updated_at } : {}),
    revision: record.revision,
    ...(record.proposalId !== undefined ? { proposalId: record.proposalId } : {}),
    ...("stats" in record ? { stats: record.stats } : {}),
  }
}

export function registerMemoryTools(server: McpServer, deps: MemoryToolsDeps): void {
  /** First thing every handler does: a refused caller is refused before anything else is judged. */
  const scopeOf = (): MemoryScope | undefined => memoryScopeOf(deps.callerScope)
  const writable = (op: string): void => {
    if (deps.caller.kind === "session" && deps.caller.memoryDisabled) throw new MemoryDisabledError(op)
  }
  const gate = (op: string): void => {
    writable(op)
    if (!memoryCommitAllowed(deps.caller)) throw new CommitNotAllowedError(op, deps.caller)
  }

  /** Stands for a revision the guard did not judge: the store never matches it. */
  const UNJUDGED = "unjudged-revision"
  /**
   * Run a write with the caller's `ifRevision`, held to the revision the
   * owner-recall guard read, so an item that changes in between is a conflict.
   * A missing `ifRevision` stays missing: the store refuses it as before.
   */
  const atJudged = async <T>(
    given: string | undefined,
    seen: string | undefined,
    write: (revision: { ifRevision?: string }) => Promise<T>,
  ): Promise<T> => {
    const ifRevision = given === undefined || given === seen ? given : UNJUDGED
    try {
      return await write(ifRevision !== undefined ? { ifRevision } : {})
    } catch (err) {
      if (err instanceof MemoryConflictError && err.expected === UNJUDGED) {
        throw new MemoryConflictError(err.id, given, err.actual)
      }
      throw err
    }
  }
  /** The stored item a write is about to change, as far as the caller can see it. */
  const storedItem = async (id: unknown, scope: MemoryScope | undefined) =>
    typeof id === "string"
      ? ((await deps.store().read(id, scope !== undefined ? { scope } : undefined)) ?? undefined)
      : undefined
  const retired = (id: string): Promise<void> =>
    journalRecall(deps.store(), [
      {
        at: new Date().toISOString(),
        item: id,
        event: "retired",
        ...(deps.caller.kind === "session" ? { session: deps.caller.id } : {}),
      },
    ])
  const statsFlag = z
    .boolean()
    .optional()
    .describe("Also return each item's recall counts (served, fired, reminded, lastRemindedAt).")

  registerMemoryRecallTool(server, {
    store: deps.store,
    caller: deps.caller,
    scopeOf,
    errors: memoryErrors,
  })

  // ── memory_search ─────────────────────────────────────────────
  const searchSchema = z.object({
    query: z.string().min(1).describe("Free-text query over titles, descriptions and bodies."),
    type: typeFilter,
    limit: z.number().int().min(1).max(100).optional().describe("Max hits. Default 20."),
  })
  type SearchInput = z.infer<typeof searchSchema>
  registerBuiltinTool<SearchInput, McpTextResult>(server, {
    id: "memory_search",
    description:
      "Search the AIP-72 memory store. Returns `hits`, each with `source` (`memory` for an item " +
      "of this store, with its `id`), `slug`, `title` and a `snippet`. Only in-force items. " +
      "Read one with memory_read.",
    inputSchema: searchSchema,
    handler: async input => {
      const scope = scopeOf()
      const filter = {
        ...(input.type !== undefined ? { type: input.type } : {}),
        ...(scope !== undefined ? { scope } : {}),
      }
      const hits = await deps.store().search(input.query, {
        ...(Object.keys(filter).length > 0 ? { filter } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      })
      return text({ hits })
    },
    transformers: [memoryErrors()],
  })

  // ── memory_list ───────────────────────────────────────────────
  const listSchema = z.object({
    type: typeFilter,
    status: z
      .union([z.enum(MEMORY_STATUSES), z.array(z.enum(MEMORY_STATUSES))])
      .optional()
      .describe("Only these statuses. Giving one turns off the in-force default."),
    tags: z
      .array(z.string().min(1))
      .optional()
      .describe('Match any of these tags, e.g. ["global", "project:acme"].'),
    inForce: z
      .boolean()
      .optional()
      .describe("Only in-force items (true) or only the others (false). Default true unless `status` is given."),
    proposals: z.boolean().optional().describe("List pending proposals instead of items."),
    stats: statsFlag,
  })
  type ListInput = z.infer<typeof listSchema>
  registerBuiltinTool<ListInput, readonly MemoryRecord[]>(server, {
    id: "memory_list",
    description:
      "List AIP-72 memory items, newest first, filtered by type, status, tags and in-force " +
      "(default: in force). `proposals: true` lists pending proposals instead. COMPACT BY " +
      "DEFAULT (id, type, slug, title, status, tags, updated_at, revision); `full: true` " +
      "returns whole records with the body. Paginate with `limit`/`cursor`.",
    inputSchema: listSchema,
    handler: async input => {
      const scope = scopeOf()
      const records = await deps.store().list({
        ...(scope !== undefined ? { scope } : {}),
        ...(input.type !== undefined ? { type: input.type } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        ...(input.inForce !== undefined ? { inForce: input.inForce } : {}),
        ...(input.proposals !== undefined ? { proposals: input.proposals } : {}),
      })
      // A proposal is not an item and has no events.
      if (!input.stats || input.proposals) return records
      const counts = await storeRecallStats(deps.store())
      return records.map(r => ({ ...r, stats: counts[r.item.id as string] ?? NO_RECALL_COUNTS }))
    },
    transformers: [
      memoryErrors(),
      paginated({
        project: compactRecord,
        keyOf: r => r.proposalId ?? r.item.id ?? null,
        maxLimit: 200,
        defaultLimit: 50,
        itemKey: "items",
      }),
    ],
  })

  // ── memory_read ───────────────────────────────────────────────
  const readSchema = z.object({ id: z.string().min(1).describe("Item id."), stats: statsFlag })
  type ReadInput = z.infer<typeof readSchema>
  registerBuiltinTool<ReadInput, McpTextResult>(server, {
    id: "memory_read",
    description:
      "Read one AIP-72 memory item by id: the whole item with its body, and its `revision` " +
      "(pass it as `ifRevision` to change the item).",
    inputSchema: readSchema,
    handler: async input => {
      const scope = scopeOf()
      const record = await deps.store().read(input.id, scope !== undefined ? { scope } : undefined)
      if (!record) throw new MemoryNotFoundError("item", input.id)
      const stats = input.stats
        ? ((await storeRecallStats(deps.store()))[input.id] ?? NO_RECALL_COUNTS)
        : undefined
      return text({ revision: record.revision, item: record.item, ...(stats ? { stats } : {}) })
    },
    transformers: [memoryErrors()],
  })

  // ── memory_write ──────────────────────────────────────────────
  const writeSchema = z.object({
    item: itemSchema,
    mode: z
      .enum(["propose", "commit"])
      .optional()
      .describe(
        'Default "propose": a proposal is never in force until committed. "commit" needs the ' +
          "operator or a supervisor.",
      ),
    ifRevision: z
      .string()
      .min(1)
      .optional()
      .describe("The revision last read; required to change an existing item."),
    fromProposal: z
      .string()
      .min(1)
      .optional()
      .describe("On a commit: the proposal this commit promotes; it is dropped once the item is written."),
  })
  type WriteInput = z.infer<typeof writeSchema>
  registerBuiltinTool<WriteInput, McpTextResult>(server, {
    id: "memory_write",
    description:
      "Write an AIP-72 memory item. Default mode `propose` records a proposal (any caller). " +
      "Mode `commit` creates or changes an item and is allowed only for the operator or a " +
      "supervisor session; changing an existing item needs its `ifRevision`. Returns the id " +
      "(or proposalId) and the revision.",
    inputSchema: writeSchema,
    handler: async input => {
      const scope = scopeOf()
      const mode = input.mode ?? "propose"
      if (mode === "commit") gate("memory_write commit")
      else writable("memory_write")
      const stored = mode === "commit" ? await storedItem(input.item.id, scope) : undefined
      if (mode === "commit") {
        assertOwnerRecallWrite("memory_write commit", deps.caller, stored?.item, toDocument(input.item))
      }
      const write = (revision: { ifRevision?: string }) =>
        deps.store().write(toDocument(input.item), {
          mode,
          ...(scope !== undefined ? { scope } : {}),
          ...revision,
          ...(mode === "commit" && input.fromProposal !== undefined ? { fromProposal: input.fromProposal } : {}),
        })
      // A proposal changes no item, so there is nothing to hold it to.
      const record = await (mode === "commit"
        ? atJudged(input.ifRevision, stored?.revision, write)
        : write(input.ifRevision !== undefined ? { ifRevision: input.ifRevision } : {}))
      return text({
        mode,
        ...(record.item.id !== undefined ? { id: record.item.id } : {}),
        ...(record.proposalId !== undefined ? { proposalId: record.proposalId } : {}),
        revision: record.revision,
      })
    },
    transformers: [memoryErrors()],
  })

  // ── memory_supersede ──────────────────────────────────────────
  const supersedeSchema = z.object({
    id: z.string().min(1).describe("The item being replaced."),
    next: itemSchema.describe("The replacing item; it must have a different id (or none, to get one)."),
    ifRevision: z.string().min(1).optional().describe("The old item's revision, as last read."),
  })
  type SupersedeInput = z.infer<typeof supersedeSchema>
  registerBuiltinTool<SupersedeInput, McpTextResult>(server, {
    id: "memory_supersede",
    description:
      "Replace an AIP-72 memory item by a new one: the new item is committed, then the old one " +
      "becomes `superseded` (still readable). Operator or supervisor only; needs the old item's " +
      "`ifRevision`.",
    inputSchema: supersedeSchema,
    handler: async input => {
      const scope = scopeOf()
      gate("memory_supersede")
      const stored = await storedItem(input.id, scope)
      assertOwnerRecallWrite("memory_supersede", deps.caller, stored?.item, toDocument(input.next))
      const { old, next } = await atJudged(input.ifRevision, stored?.revision, revision =>
        deps.store().supersede(input.id, toDocument(input.next), {
          ...(scope !== undefined ? { scope } : {}),
          ...revision,
        }),
      )
      await retired(input.id)
      return text({
        old: { id: old.item.id, status: memoryStatus(old.item), revision: old.revision },
        next: { id: next.item.id, revision: next.revision },
      })
    },
    transformers: [memoryErrors()],
  })

  // ── memory_archive ────────────────────────────────────────────
  const archiveSchema = z.object({
    id: z.string().min(1).describe("Item id."),
    ifRevision: z.string().min(1).optional().describe("The item's revision, as last read."),
  })
  type ArchiveInput = z.infer<typeof archiveSchema>
  registerBuiltinTool<ArchiveInput, McpTextResult>(server, {
    id: "memory_archive",
    description:
      "Retire an AIP-72 memory item: its status becomes `archived`, it stays readable, it is " +
      "no longer in force. Operator or supervisor only; needs `ifRevision`.",
    inputSchema: archiveSchema,
    handler: async input => {
      const scope = scopeOf()
      gate("memory_archive")
      const stored = await storedItem(input.id, scope)
      assertOwnerRecallWrite("memory_archive", deps.caller, stored?.item)
      const record = await atJudged(input.ifRevision, stored?.revision, revision =>
        deps.store().archive(input.id, { ...(scope !== undefined ? { scope } : {}), ...revision }),
      )
      // Archiving an archived item changes nothing, so it journals nothing.
      if (record.revision !== stored?.revision) await retired(input.id)
      return text({ id: record.item.id, status: memoryStatus(record.item), revision: record.revision })
    },
    transformers: [memoryErrors()],
  })

  // ── memory_dismiss ────────────────────────────────────────────
  const dismissSchema = z.object({
    proposalId: z.string().min(1).describe("The pending proposal to drop."),
  })
  type DismissInput = z.infer<typeof dismissSchema>
  registerBuiltinTool<DismissInput, McpTextResult>(server, {
    id: "memory_dismiss",
    description:
      "Drop a pending AIP-72 memory proposal that will not be committed. Nothing in force is " +
      "erased. Operator or supervisor only.",
    inputSchema: dismissSchema,
    handler: async input => {
      const scope = scopeOf()
      gate("memory_dismiss")
      await deps.store().dismiss(input.proposalId, scope !== undefined ? { scope } : undefined)
      return text({ proposalId: input.proposalId, dismissed: true })
    },
    transformers: [memoryErrors()],
  })
}
