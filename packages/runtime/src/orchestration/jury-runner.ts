/**
 * Jury runner — the daemon-side owner of jury runs. One singleton per daemon,
 * shared by the `jury_*` MCP tools (the `ReviewRunner` of the jury primitive).
 *
 * A run is `runJury` (the pure core, `@agentproto/jury`) with:
 *   - a juror port that starts each juror as a child session (`jury-juror-host.ts`);
 *   - a journal on disk under the daemon's state directory, appended after
 *     every COMPLETE round (the core writes nothing for a half-done round), so
 *     a run can be resumed from its last complete round;
 *   - `juries.json` resolution (a named jury becomes `jurors`) and the spending
 *     ceilings: per jury (`protocol.maxCostUsd`) and per `batchId`.
 *
 * State, per run, in `<stateDir>/<juryId>/`:
 *   run.json      request, status, timestamps, report (when finished)
 *   journal.jsonl one conversation turn per line (the AIP-48 `Turn` shape)
 *
 * A daemon restart leaves `run.json` at `running`; `recoverInterrupted()` marks
 * those `interrupted`. `start({ resume })` continues one from its journal.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { randomUUID } from "node:crypto"
import { appendFile, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  JuryRequestError,
  JuryRequestSchema,
  runJury,
  type JournalPort,
  type JournalTurn,
  type JournalTurnInput,
  type JuryReport,
  type JuryRequest,
} from "@agentproto/jury"
import { JuryConfigError, resolveJuryRequest, type JuriesFile } from "../config/jury-config.js"
import type { JurorHost } from "./jury-juror-host.js"

export const defaultJuryStateDir = (): string => join(agentprotoHome(), "juries")

export type JuryRunStatus = "running" | "done" | "failed" | "cancelled" | "interrupted"

export interface JuryRun {
  juryId: string
  status: JuryRunStatus
  startedAt: string
  finishedAt?: string
  batchId?: string
  /** The request as run: `jury` already resolved into `jurors`. */
  request: JuryRequest
  /** The effective per-jury spending ceiling (after the batch ceiling). */
  maxCostUsd?: number
  /** Metered spend so far (USD), refreshed as rounds are journaled. */
  spentUsd?: number
  /** Session ids launched so far (live view while running). */
  sessionIds: string[]
  /** How many complete rounds the journal holds. */
  roundsCompleted: number
  journalPath: string
  report?: JuryReport
  error?: string
  /** True when this run continued an earlier journal. */
  resumed?: boolean
}

export interface StartJuryInput {
  request?: JuryRequest
  /** Continue an interrupted, cancelled or failed run from its journal. */
  resume?: string
  /** Per-jury spending ceiling, USD. On `resume` it replaces the ceiling the run
   *  was first granted (how a run stopped by `cost-cap` is continued); without
   *  it a resumed run keeps at most its first ceiling. Still lowered to what the
   *  batch has left. */
  maxCostUsd?: number
  /** Host-side ceiling for the whole `batchId`, USD (metered billing). */
  batchMaxCostUsd?: number
  parentSessionId?: string
}

export interface JuryRunnerDeps {
  stateDir?: string
  host: JurorHost
  /** The host's `juries.json`, read per start. */
  loadFile: () => Promise<JuriesFile>
  now?: () => number
  /** Core entry point — injectable for tests. */
  run?: typeof runJury
}

/** JSONL journal with the append/read shape of a conversation substrate. */
export async function createFileJournal(path: string): Promise<JournalPort & { readonly turns: readonly JournalTurn[] }> {
  const turns: JournalTurn[] = []
  try {
    const text = await readFile(path, "utf8")
    for (const line of text.split("\n")) {
      if (!line.trim()) continue
      try {
        turns.push(JSON.parse(line) as JournalTurn)
      } catch {
        // a torn last line (process died mid-write) is dropped: the round it
        // belonged to was not complete
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
  }
  let chain: Promise<unknown> = Promise.resolve()
  return {
    kind: "file",
    location: path,
    get turns() {
      return turns
    },
    append(input: JournalTurnInput) {
      const turn: JournalTurn = {
        ...input,
        id: `turn-${turns.length + 1}`,
        timestamp: input.timestamp ?? new Date().toISOString(),
      }
      turns.push(turn)
      const write = chain.then(() => appendFile(path, `${JSON.stringify(turn)}\n`, "utf8"))
      chain = write.catch(() => undefined)
      return write.then(() => turn)
    },
    async read(since?: string) {
      if (since === undefined) return [...turns]
      const at = turns.findIndex((t) => t.id === since)
      return at < 0 ? [...turns] : turns.slice(at + 1)
    },
  }
}

const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export interface JuryRunner {
  start(input: StartJuryInput): Promise<JuryRun>
  get(juryId: string): Promise<JuryRun | undefined>
  list(): Promise<JuryRun[]>
  /** Resolves when the run settles (immediately for a settled or unknown id). */
  wait(juryId: string): Promise<JuryRun | undefined>
  /** Stop a running jury: its juror sessions are killed; the journal is kept. */
  cancel(juryId: string): Promise<JuryRun | undefined>
  /** Mark runs a previous daemon left `running` as `interrupted`. */
  recoverInterrupted(): Promise<string[]>
}

export function createJuryRunner(deps: JuryRunnerDeps): JuryRunner {
  const stateDir = deps.stateDir ?? defaultJuryStateDir()
  const runCore = deps.run ?? runJury
  const live = new Map<string, { run: JuryRun; done: Promise<void>; abort: AbortController }>()
  /** Smallest batch ceiling seen per batch in this process (it only shrinks). */
  const batchCaps = new Map<string, number>()

  const dirOf = (id: string) => join(stateDir, id)
  const runFile = (id: string) => join(dirOf(id), "run.json")

  async function persist(run: JuryRun): Promise<void> {
    await mkdir(dirOf(run.juryId), { recursive: true })
    const tmp = `${runFile(run.juryId)}.tmp`
    await writeFile(tmp, JSON.stringify(run, null, 2), "utf8")
    await rename(tmp, runFile(run.juryId))
  }

  async function load(id: string): Promise<JuryRun | undefined> {
    // `.` and `..` match the character class but name the state directory or its parent.
    if (!/^[A-Za-z0-9._-]+$/.test(id) || id === "." || id === "..") return undefined
    try {
      return JSON.parse(await readFile(runFile(id), "utf8")) as JuryRun
    } catch {
      return undefined
    }
  }

  /** Spent so far in a batch by the OTHER runs: settled runs' reports and the
   *  spend journaled so far by running ones. The ceiling is checked when a jury
   *  starts and handed to it as its own cap, so several juries running at once
   *  can together overshoot by the rounds they have in flight — it is not a
   *  worst-case reservation (that would let a finite batch run one jury at a
   *  time). */
  async function batchSpent(batchId: string, except: string): Promise<number> {
    let spent = 0
    for (const run of await listRuns()) {
      if (run.batchId !== batchId || run.juryId === except) continue
      if (run.status === "running" && live.has(run.juryId)) spent += run.spentUsd ?? 0
      else spent += run.report?.cost.totalUsd ?? 0
    }
    return spent
  }

  async function listRuns(): Promise<JuryRun[]> {
    let names: string[] = []
    try {
      names = await readdir(stateDir)
    } catch {
      // no state yet
    }
    const runs = await Promise.all(names.map((n) => load(n)))
    const merged = runs.filter((r): r is JuryRun => r !== undefined).map((r) => live.get(r.juryId)?.run ?? r)
    for (const { run } of live.values()) if (!merged.some((r) => r.juryId === run.juryId)) merged.push(run)
    return merged.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  }

  async function start(input: StartJuryInput): Promise<JuryRun> {
    const file = await deps.loadFile()
    let juryId: string
    let request: JuryRequest
    let resumed = false
    let priorCap: number | undefined
    if (input.resume) {
      juryId = input.resume
      if (live.has(juryId)) throw new JuryRequestError(`jury ${juryId} is still running`)
      const prior = await load(juryId)
      if (!prior) throw new JuryRequestError(`no jury ${juryId} to resume (state: ${stateDir})`)
      if (prior.status === "done") throw new JuryRequestError(`jury ${juryId} is already complete; start a new one`)
      request = prior.request
      priorCap = prior.maxCostUsd
      resumed = true
    } else {
      if (!input.request) throw new JuryRequestError("jury_run needs `request` (or `resume`)")
      juryId = `jury-${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}-${randomUUID().slice(0, 6)}`
      request = resolveJuryRequest(input.request, file)
    }

    const parsed = JuryRequestSchema.safeParse(request)
    if (!parsed.success) {
      throw new JuryRequestError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "))
    }
    if (!parsed.data.jurors) {
      throw new JuryConfigError(`jury "${parsed.data.jury}" has no jurors: pass \`jurors\` or define it in juries.json`)
    }
    const batchId = parsed.data.batchId

    // Spending ceilings: the request's own, lowered to what the batch has left.
    let maxCostUsd = input.maxCostUsd ?? parsed.data.protocol.maxCostUsd
    if (batchId) {
      const cap = Math.min(...[input.batchMaxCostUsd, batchCaps.get(batchId), file.maxCostUsdPerBatch].filter((v): v is number => v !== undefined), Number.POSITIVE_INFINITY)
      if (Number.isFinite(cap)) {
        batchCaps.set(batchId, cap)
        const left = cap - (await batchSpent(batchId, juryId))
        if (left <= 0) throw new JuryRequestError(`batch "${batchId}" has reached its spending ceiling (${cap} USD)`)
        maxCostUsd = maxCostUsd === undefined ? left : Math.min(maxCostUsd, left)
      }
    }
    // A resumed run never gets more headroom than it was first granted.
    if (resumed && input.maxCostUsd === undefined) {
      maxCostUsd = maxCostUsd !== undefined && priorCap !== undefined ? Math.min(maxCostUsd, priorCap) : (maxCostUsd ?? priorCap)
    }
    const effective: JuryRequest = {
      ...request,
      protocol: { ...(request.protocol ?? {}), ...(maxCostUsd !== undefined ? { maxCostUsd } : {}) } as JuryRequest["protocol"],
    }

    await mkdir(dirOf(juryId), { recursive: true })
    const journalPath = join(dirOf(juryId), "journal.jsonl")
    const journal = await createFileJournal(journalPath)
    const run: JuryRun = {
      juryId,
      status: "running",
      startedAt: new Date().toISOString(),
      ...(batchId ? { batchId } : {}),
      request,
      ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      sessionIds: [],
      // A resumed run already spent what its replayed rounds cost.
      spentUsd: journal.turns.reduce((sum, t) => sum + ((t.meta?.cost as { usd?: number } | undefined)?.usd ?? 0), 0),
      roundsCompleted: journal.turns.filter((t) => t.meta?.kind === "round-end").length,
      journalPath,
      ...(resumed ? { resumed: true } : {}),
    }
    await persist(run)

    const abort = new AbortController()
    const subjectRoot = parsed.data.subject.root
    const port = deps.host.forRun({
      runId: juryId,
      ...(subjectRoot ? { cwd: subjectRoot } : {}),
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      signal: abort.signal,
    })
    // Live view: rounds done and sessions started, refreshed as the core writes.
    const watched: JournalPort = {
      kind: journal.kind,
      ...(journal.location ? { location: journal.location } : {}),
      read: (since) => journal.read(since),
      async append(turn) {
        const t = await journal.append(turn)
        run.roundsCompleted = journal.turns.filter((x) => x.meta?.kind === "round-end").length
        run.sessionIds = port.sessionIds()
        const cost = (turn.meta?.cost as { usd?: number } | undefined)?.usd
        if (typeof cost === "number") run.spentUsd = (run.spentUsd ?? 0) + cost
        await persist(run).catch(() => undefined)
        return t
      },
    }

    const done = (async () => {
      try {
        const report = await runCore(effective, {
          juror: port,
          journal: watched,
          resume: journal.turns.length > 0,
          signal: abort.signal,
        })
        run.report = report
        run.sessionIds = port.sessionIds()
        run.status = abort.signal.aborted ? "cancelled" : report.status === "interrupted" ? "interrupted" : "done"
      } catch (err) {
        run.status = abort.signal.aborted ? "cancelled" : "failed"
        run.error = errMessage(err)
      } finally {
        run.finishedAt = new Date().toISOString()
        await port.close().catch(() => undefined)
        live.delete(juryId)
        await persist(run).catch(() => undefined)
      }
    })()
    live.set(juryId, { run, done, abort })
    return run
  }

  return {
    start,
    async get(id) {
      return live.get(id)?.run ?? (await load(id))
    },
    list: listRuns,
    async wait(id) {
      const entry = live.get(id)
      if (entry) await entry.done
      return live.get(id)?.run ?? (await load(id))
    },
    async cancel(id) {
      const entry = live.get(id)
      if (!entry) return load(id)
      entry.abort.abort()
      await entry.done
      return entry.run
    },
    async recoverInterrupted() {
      const marked: string[] = []
      for (const run of await listRuns()) {
        if (run.status !== "running" || live.has(run.juryId)) continue
        run.status = "interrupted"
        run.finishedAt = new Date().toISOString()
        run.error = "the daemon stopped while this jury was running; resume it with `resume`"
        await persist(run).catch(() => undefined)
        marked.push(run.juryId)
      }
      return marked
    },
  }
}
