/**
 * Task links: the edges between a task and the sessions and pull requests
 * that work on it. Pure helpers, the in-process writer the ledger hands back
 * (`createLinkWriter`, no tool, route or app call is wired to it) and the
 * glue the daemon calls:
 *
 *   - `linkSpawnedTask` / `taskBoardPin`: `agent_start({ taskId })` records
 *     the new session on the task and claims it for the session.
 *   - `createPrTextLinker`: wired to the registry's `onOpenedPr` hook and to
 *     the PR sweep; links a PR to the tasks of its session at once, then to
 *     the tasks its title, branch and body name.
 *   - `settlePr`: the sweep writes a final forge verdict on every task
 *     carrying the url.
 */

import type { TaskCaller, TaskLedger, TaskRecord, TaskWriteResult } from "./task-ledger.js"

/** Why a pull request is attached to a task. `mention` never closes. */
export type TaskPrLinkedBy = "spawn" | "claim" | "closing-word" | "mention"

export interface TaskPrLink {
  url: string
  number: number
  linkedBy: TaskPrLinkedBy
  /** Set once the forge reports a final state. */
  state?: "merged" | "closed"
  mergedAt?: string
}

/** Outcome of recording a spawned session on a task. */
export type TaskSessionLinkResult =
  | { linked: false; reason: string }
  | { linked: true; taskClaim: "claimed" | "linked-only"; reason?: string }

/** In-process only: handed back on the ledger object, never wired to a tool. */
export interface TaskLinkWriter {
  /** Record `sessionId` on the task and claim it through the claim CAS. The
   *  task is looked up as `by` (the session that spawned it; absent = the
   *  operator), so a spawner may name a task on its own board. */
  linkSession(taskId: string, sessionId: string, by?: string): TaskSessionLinkResult
  /** Attach a PR to every open task it belongs to; returns the task ids touched. */
  linkPr(input: TaskPrLinkInput): string[]
  /** Write a final verdict on every task carrying `url`; returns the task ids changed. */
  settlePr(url: string, state: "merged" | "closed", mergedAt?: string): string[]
}

export interface TaskPrLinkInput {
  url: string
  number: number
  /** The session the PR was attached to, when there is one. */
  sessionId?: string
  /** PR title, head branch and body, when known: scanned for task ids. */
  text?: string
}

const LINK_RANK: Record<TaskPrLinkedBy, number> = { "closing-word": 3, spawn: 2, claim: 2, mention: 1 }

const TASK_ID = "task_[0-9a-f]{8}"
const CLOSING_RE = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[:\\s]+(${TASK_ID})\\b`, "gi")
const MENTION_RE = new RegExp(`\\b${TASK_ID}\\b`, "gi")

/** Task ids a text names: `closing` after a Closes/Fixes/Resolves word, `mentions` anywhere else. */
export function taskRefsInText(text: string): { closing: Set<string>; mentions: Set<string> } {
  const closing = new Set<string>()
  const mentions = new Set<string>()
  for (const m of text.matchAll(CLOSING_RE)) closing.add(m[1]!.toLowerCase())
  for (const m of text.matchAll(MENTION_RE)) {
    const id = m[0].toLowerCase()
    if (!closing.has(id)) mentions.add(id)
  }
  return { closing, mentions }
}

/** The link list with `link` merged in: one entry per url, the strongest reason kept. `undefined` when nothing changed. */
export function mergePrLink(prs: readonly TaskPrLink[] | undefined, link: TaskPrLink): TaskPrLink[] | undefined {
  const list = prs ?? []
  const at = list.findIndex(p => p.url === link.url)
  if (at === -1) return [...list, link]
  if (LINK_RANK[link.linkedBy] <= LINK_RANK[list[at]!.linkedBy]) return undefined
  return list.map((p, i) => (i === at ? { ...p, linkedBy: link.linkedBy } : p))
}

const isOpen = (t: TaskRecord): boolean => t.status !== "done" && t.status !== "failed" && t.status !== "cancelled"

/** Why a session may not take this task, when it may not. */
function claimRefusal(task: TaskRecord): string | undefined {
  if (task.owner === "human") return "human-owner"
  if (task.status === "awaiting_approval") return "awaiting-approval"
  if (task.hold) return "hold"
  return undefined
}

export function createLinkWriter(deps: {
  tasks: Map<string, TaskRecord>
  lookup(taskId: string, caller: TaskCaller): TaskRecord | undefined
  claim(input: { taskId: string; rev: number }, caller: TaskCaller): TaskWriteResult
  /** The `taskId` a session was spawned for (`meta.taskId`). */
  spawnedFor(sessionId: string): string | undefined
  touch(task: TaskRecord): void
  emit(task: TaskRecord): void
  persist(): void
}): TaskLinkWriter {
  const { tasks } = deps

  const write = (task: TaskRecord, change: (t: TaskRecord) => void): void => {
    change(task)
    deps.touch(task)
    deps.emit(task)
    deps.persist()
  }

  const addSession = (task: TaskRecord, sessionId: string): void => {
    if (task.sessions?.includes(sessionId)) return
    write(task, t => {
      t.sessions = [...(t.sessions ?? []), sessionId]
    })
  }

  return {
    linkSession(taskId, sessionId, by) {
      const task = deps.lookup(taskId, by ? { kind: "session", sessionId: by } : { kind: "operator" })
      if (!task) return { linked: false, reason: "task not found" }
      if (!isOpen(task)) return { linked: false, reason: `task is ${task.status}` }
      let reason = claimRefusal(task)
      const self: TaskCaller = { kind: "session", sessionId }
      // A session that cannot read the task's board must not own it: it would
      // hold a task it can neither see nor update.
      if (reason === undefined && !deps.lookup(taskId, self)) reason = "board-unreachable"
      if (reason === undefined) {
        // The spawner was authorized above; the claim runs as the new session
        // through the ledger's own claim, which checks the session's access.
        const claimed = deps.claim({ taskId, rev: task.rev }, self)
        if (claimed.ok) return { linked: true, taskClaim: "claimed" }
        reason = claimed.conflict ? (task.owner ? `owned-by-${task.owner}` : "lost-race") : claimed.error
      }
      addSession(task, sessionId)
      return { linked: true, taskClaim: "linked-only", reason: reason ?? "not claimed" }
    },

    linkPr(input) {
      const wanted = new Map<string, TaskPrLinkedBy>()
      const want = (taskId: string, by: TaskPrLinkedBy): void => {
        const prev = wanted.get(taskId)
        if (prev === undefined || LINK_RANK[by] > LINK_RANK[prev]) wanted.set(taskId, by)
      }
      if (input.sessionId) {
        const spawned = deps.spawnedFor(input.sessionId)
        for (const t of tasks.values()) {
          if (t.taskId === spawned) want(t.taskId, "spawn")
          else if (t.owner === input.sessionId || t.sessions?.includes(input.sessionId)) want(t.taskId, "claim")
        }
      }
      if (input.text) {
        const refs = taskRefsInText(input.text)
        for (const id of refs.mentions) want(id, "mention")
        for (const id of refs.closing) want(id, "closing-word")
      }
      const touched: string[] = []
      for (const [taskId, linkedBy] of wanted) {
        const task = tasks.get(taskId)
        if (!task || !isOpen(task)) continue
        const next = mergePrLink(task.prs, { url: input.url, number: input.number, linkedBy })
        if (!next) continue
        write(task, t => {
          t.prs = next
        })
        touched.push(taskId)
      }
      return touched
    },

    settlePr(url, state, mergedAt) {
      const touched: string[] = []
      for (const task of tasks.values()) {
        const link = task.prs?.find(p => p.url === url)
        if (!link || link.state === state) continue
        write(task, t => {
          t.prs = t.prs!.map(p =>
            p.url === url ? { ...p, state, ...(mergedAt !== undefined ? { mergedAt } : {}) } : p,
          )
        })
        touched.push(task.taskId)
      }
      return touched
    },
  }
}

/** Reads a PR's title, head branch and body joined; `null` when the forge could not be asked. */
export type PrTextReader = (url: string) => Promise<string | null>

export interface PrTextLinker {
  /** The registry's `onOpenedPr` body: link now, read the PR text in the background. */
  opened(sessionId: string, pr: { url: string; number: number }): void
  /** Retry the text read of PRs whose first read failed, at most `max` per call. */
  retryPending(max?: number): Promise<void>
  clear(): void
}

/** Longest one text read may take before it counts as a failure. */
export const PR_TEXT_READ_TIMEOUT_MS = 20_000
/** Reads tried per PR (the first one at open time included) before the url is given up. */
export const PR_TEXT_MAX_ATTEMPTS = 6
/** Backoff cap, in retry passes: after the n-th failure the url waits 2^(n-1) passes, at most this many. */
const PR_TEXT_MAX_BACKOFF_PASSES = 16

/**
 * Links a PR to its session's tasks at once, then reads its title, branch and
 * body and links the tasks they name (`Closes task_…` / plain mentions). A
 * read that fails (or takes over {@link PR_TEXT_READ_TIMEOUT_MS}) is retried on
 * later passes with a growing wait, walking the waiting urls with a rotating
 * cursor so no url starves the others; once one read succeeds the url is never
 * asked again, and after {@link PR_TEXT_MAX_ATTEMPTS} failures it is dropped.
 * Best-effort: never throws, never blocks.
 */
export function createPrTextLinker(writer: TaskLinkWriter, read: PrTextReader | undefined): PrTextLinker {
  interface Waiting {
    url: string
    number: number
    attempts: number
    /** First retry pass this url may be read in. */
    dueAt: number
  }
  const pending = new Map<string, Waiting>()
  let pass = 0
  let cursor = 0

  const readBounded = (url: string): Promise<string | null> =>
    new Promise<string | null>(resolve => {
      const timer = setTimeout(() => resolve(null), PR_TEXT_READ_TIMEOUT_MS)
      timer.unref?.()
      Promise.resolve()
        .then(() => read!(url))
        .then(
          text => {
            clearTimeout(timer)
            resolve(text)
          },
          () => {
            clearTimeout(timer)
            resolve(null)
          },
        )
    })

  const attempt = async (pr: { url: string; number: number }, attempts: number): Promise<void> => {
    if (!read) return
    const text = await readBounded(pr.url)
    if (text === null) {
      if (attempts >= PR_TEXT_MAX_ATTEMPTS) {
        pending.delete(pr.url)
        return
      }
      const wait = Math.min(2 ** (attempts - 1), PR_TEXT_MAX_BACKOFF_PASSES)
      pending.set(pr.url, { ...pr, attempts, dueAt: pass + wait })
      return
    }
    pending.delete(pr.url)
    if (text) {
      try {
        writer.linkPr({ ...pr, text })
      } catch {
        // Swallowed: a link failure must not break the sweep.
      }
    }
  }
  return {
    opened(sessionId, pr) {
      try {
        writer.linkPr({ url: pr.url, number: pr.number, sessionId })
      } catch {
        // Swallowed: a link failure must not break PR recording.
      }
      void attempt(pr, 1)
    },
    async retryPending(max = 10) {
      pass++
      const due = [...pending.values()].filter(w => w.dueAt <= pass)
      if (due.length === 0) return
      const start = cursor % due.length
      const batch = [...due.slice(start), ...due.slice(0, start)].slice(0, max)
      cursor = (start + batch.length) % due.length
      for (const w of batch) await attempt(w, w.attempts + 1)
    },
    clear() {
      pending.clear()
      pass = 0
      cursor = 0
    },
  }
}

/** `meta.boardId` to stamp on a session spawned for `taskId`: the task's own board, so the session can use its task verbs. Empty when unknown or not reachable by the spawner. */
export function taskBoardPin(
  ledger: Pick<TaskLedger, "get"> | undefined,
  taskId: string | undefined,
  by: string | undefined,
  explicitBoardId: string | undefined,
): { boardId?: string } {
  if (!taskId || explicitBoardId) return {}
  const task = ledger?.get(taskId, by ? { kind: "session", sessionId: by } : { kind: "operator" })
  return task ? { boardId: task.boardId } : {}
}

/**
 * The `agent_start` answer fields for a spawn that named a `taskId`: records
 * the new session on the task and reports whether it took ownership.
 * Empty when no task was named; a spawn that reused an existing session
 * links nothing and says so.
 */
export function linkSpawnedTask(
  writer: Partial<TaskLinkWriter> | undefined,
  taskId: string | undefined,
  spawned: { deduped?: boolean; descriptor: { id: string } },
  by: string | undefined,
): { taskClaim?: "claimed" | "linked-only"; taskClaimReason?: string } {
  if (!taskId) return {}
  if (spawned.deduped) return { taskClaimReason: "deduped" }
  if (!writer?.linkSession) return { taskClaimReason: "not linked: no task ledger" }
  // Best-effort like the other post-spawn steps: never sinks a spawn that worked.
  try {
    const res = writer.linkSession(taskId, spawned.descriptor.id, by)
    if (!res.linked) return { taskClaimReason: `not linked: ${res.reason}` }
    return { taskClaim: res.taskClaim, ...(res.reason ? { taskClaimReason: res.reason } : {}) }
  } catch (err) {
    return { taskClaimReason: `not linked: ${err instanceof Error ? err.message : String(err)}` }
  }
}
