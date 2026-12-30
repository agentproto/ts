/**
 * AIP-41 routine runtime bridge — the piece that was missing before this
 * file existed: nothing read `.routines/<id>/ROUTINE.md` and turned it into a
 * live scheduled job. See `packages/routine/README.md` "Runtime bridge"
 * section for the full design writeup.
 *
 * `reconcile()` scans `<workspace>/.routines/<id>/ROUTINE.md`, validates each
 * with `@agentproto/routine`'s `parseRoutineManifest`, and for every
 * `enabled:true` + `schedule.kind:"cron"` routine registers (or updates) a
 * `CronScheduler` job tagged `label:"routine:<id>"`. `trigger()` fires a
 * routine's target immediately — bypassing both its schedule and its
 * `enabled` flag, same as `cron_run` bypasses an existing job's schedule —
 * without requiring a registered job to exist.
 *
 * Every target kind (tool / agent / workflow) resolves to the SAME
 * `{ tool, inputs }` pair before it ever reaches `CronScheduler` or
 * `dispatchTool` — one execution path, not three. `target.action` (AIP-39)
 * is validated but not dispatchable: no action resolver exists in this
 * runtime yet.
 */

import { readdirSync, readFileSync, existsSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { parseRoutineManifest, type RoutineFrontmatter } from "@agentproto/routine"
import type { CronScheduler, CronAction } from "./cron-scheduler.js"
import { toAgentStartCall } from "../spawn/agent-start-schema.js"
import type { HostEventRegistration } from "@agentproto/lifecycle"
import { resolveRoutineEventBinding, type ResolvedEventBinding } from "../action-hooks/event-bindings.js"
import { appOwner, loadReconcilerState, saveReconcilerState, WORKSPACE_OWNER } from "./routine-owners/owner-state.js"
import { createReconcileGate } from "./routine-owners/reconcile-gate.js"
import { RoutineError } from "../routines/routine-error.js"
import { fireByHand } from "../operator-proof/context.js"
import { resolveWorkflowRef, type WorkflowRefOptions } from "../routines/workflow-ref.js"
import type { AgentRoutineEntry, AgentRoutineRead } from "../routines/agent-routine-source.js"
import { agentRoutineFingerprint, compareConsent, fingerprintFilePart, isStaleFingerprintFormat, legacyRoutineFingerprint, loadAgentRoutineConsent, saveAgentRoutineConsent, workflowFileState } from "../routines/agent-routine-consent.js"

const JOB_LABEL_PREFIX = "routine:"
/** Why a legacy app routine (switched on before app routines were bound) whose target did not resolve is kept off. */
const APP_UNBOUND_REASON =
  "it was switched on before app routines were bound to what they run, and its target did not resolve, so nothing it would run was reviewed; switch it on again once its target resolves"

export interface RoutineDispatchTool {
  tool: string
  inputs: Record<string, unknown>
}

/**
 * Lowers a validated routine `target` to the one shape every execution path
 * understands. Throws a clear, caller-facing error for shapes this runtime
 * bridge doesn't dispatch yet (`action`, and the `ref`/`inline` forms of
 * `workflow` — see the SPEC for why).
 *
 * `routineId`, when passed, is stamped onto an `agent` target's `agent_start`
 * call as `origin: "routine:<id>"` (unless the target sets its own) — the
 * same convention `cron-scheduler.ts`'s native `kind:"agent"` action uses
 * for `origin: "cron:<jobId>"` — so a routine-fired session is attributable back to its
 * routine in `session_list` / the sessions tree instead of looking like a
 * manual launch. `tool` targets pass inputs through verbatim (unchanged):
 * their handlers aren't guaranteed to accept `origin`. A `workflow` target is
 * additionally bound to the routine's workspace root when
 * {@link RoutineTargetOptions.workspaceRoot} is set (see below).
 */
export interface RoutineTargetOptions extends WorkflowRefOptions {
  /**
   * The workspace root whose `.routines/<id>/ROUTINE.md` this target came
   * from. When set, a `target.workflow.file` relative path resolves against
   * it, the dispatched `workflow_run_file` call is bound to it via `cwd`,
   * and its `input.repoRoot` defaults to it unless the routine already sets
   * one. Omit to lower the target verbatim (the pre-workspace behaviour).
   */
  workspaceRoot?: string
}

export function routineTargetToToolCall(
  target: RoutineFrontmatter["target"],
  routineId?: string,
  opts: RoutineTargetOptions = {},
): RoutineDispatchTool {
  if ("tool" in target) {
    return { tool: target.tool, inputs: (target.inputs as Record<string, unknown> | undefined) ?? {} }
  }
  if ("agent" in target) {
    // The whole `target.agent` object is agent_start input — validated
    // against the shared schema, so any agent_start field works here too.
    return toAgentStartCall(target.agent, {
      ...(routineId ? { origin: `${JOB_LABEL_PREFIX}${routineId}` } : {}),
      context: routineId ? `routine '${routineId}' target.agent` : "target.agent",
    })
  }
  if ("workflow" in target) {
    const w = target.workflow
    let file = typeof w === "string" ? w : w.file
    if (!file && typeof w !== "string" && w.ref !== undefined) {
      file = resolveWorkflowRef(w.ref, opts, routineId)
    }
    if (!file) {
      throw new RoutineError("ROUTINE_INVALID",
        "target.workflow: only the 'file' and 'ref' forms (or a bare string, treated as a file path) are " +
          "dispatchable by this runtime - an 'inline' workflow has no saved-workflow registry to resolve against.",
      )
    }
    const inputs = (target.inputs as Record<string, unknown> | undefined) ?? undefined
    const workspaceRoot = opts.workspaceRoot
    const path = workspaceRoot && !isAbsolute(file) ? resolve(workspaceRoot, file) : file
    // The routine's workspace is the run's default repo, never the daemon's
    // active workspace. An explicit `repoRoot` input always wins.
    const boundInputs =
      workspaceRoot === undefined
        ? inputs
        : { ...(inputs ?? {}), ...(inputs && "repoRoot" in inputs ? {} : { repoRoot: workspaceRoot }) }
    return {
      tool: "workflow_run_file",
      inputs: {
        path,
        ...(boundInputs ? { input: boundInputs } : {}),
        ...(workspaceRoot !== undefined ? { cwd: workspaceRoot } : {}),
      },
    }
  }
  // target.action — AIP-39 ACTION ref. Validated by the schema, not dispatchable here.
  throw new RoutineError("ROUTINE_INVALID",
    `target.action ('${(target as { action: string }).action}') is not dispatchable by this runtime bridge — ` +
      "no AIP-39 action resolver is wired. Use target.tool instead.",
  )
}

interface ScheduleCronShape {
  kind: "cron"
  cron: string
  timezone?: string
}

function isScheduleCron(schedule: unknown): schedule is ScheduleCronShape {
  return (
    !!schedule &&
    typeof schedule === "object" &&
    (schedule as { kind?: unknown }).kind === "cron" &&
    typeof (schedule as { cron?: unknown }).cron === "string"
  )
}

/** A routine an installed app brings (APP.md `routines:`), the second routine source after a workspace's `.routines/`. */
export interface AppRoutineSource {
  appId: string
  /** The entry's `id`; the ROUTINE.md's own `id` must equal it. */
  id: string
  file: string
  appDir: string
  /** Workflows the app bundles: a bare workflow `ref` resolves to one of them. */
  workflows: readonly { id: string; path: string }[]
}

interface ParsedRoutine {
  file: string
  frontmatter: RoutineFrontmatter
  /** The source that declares it: the workspace folder, or `app:<appId>`. Kept as is, never derived from the id. */
  owner: string
  /** Set for an app-owned routine; `frontmatter.id` is then the host id `<appId>/<id>`. */
  app?: AppRoutineSource
  /** Set for a routine an agent card declares; `frontmatter.id` is then the name `agent:<cardKey>/<id>`. */
  agent?: AgentRoutineEntry
  /** For an agent or app routine: the fingerprint of what a person would consent to now (schedule, target, trigger identity, and the file a workflow target points to). */
  fingerprint?: string
  /** The same routine's `v1:` fingerprint (no identity), to upgrade a consent stored before `v2:`. */
  legacyFingerprint?: string
  targetError?: RoutineError
  workflowRegistry?: WorkflowRefOptions["registry"]
}

/** What `list()` returns: the definition with the source that declares it and its real state. */
export type RoutineListEntry = RoutineFrontmatter & {
  /** `workspace`, `app:<appId>` or `agent:<cardKey>`. */
  owner?: string
  source?: "workspace" | "app" | "agent"
  /** An agent or app routine that was switched back off because its schedule, target, identity or resolved workflow file changed, with why. */
  consentRevoked?: string
  /** An agent or app routine: what a person consents to now. Pass it back to `routine_set_enabled` to switch on exactly this version. */
  fingerprint?: string
  /** An agent or app routine a person switched on that does not run because its file says `enabled: false` (the consent is kept). */
  pausedByFile?: true
}

/** One routine as a read-only inspection sees it: the same scan as `reconcile()`, without registering or deleting anything. */
export interface RoutineInspectEntry extends RoutineListEntry {
  /** The effective state after consent, file `enabled` and app `routineState`. */
  effectiveEnabled: boolean
  /** The ROUTINE.md file this entry was read from (absolute). */
  file: string
  /** Set for an app routine: the app that declares it. */
  appId?: string
  /** The lowered target call (`{ tool, inputs }`), absent when the target does not resolve. */
  targetCall?: RoutineDispatchTool
  /** Why the target could not be lowered, when it did not resolve. */
  targetError?: string
}

export interface RoutineInspectResult {
  routines: RoutineInspectEntry[]
  errors: ReconcileResult["errors"]
}

export interface ReconcileResult {
  /** Routine ids that now have a live cron job registered. */
  registered: string[]
  /**
   * Routine ids whose job was present at a previous reconcile but had vanished
   * from the scheduler and was re-registered on this pass. Empty on a clean
   * pass; a non-empty list means something (a lost persistence file, a manual
   * delete, a restart that dropped the job) took a declared schedule offline
   * and the reconcile healed it.
   */
  reRegistered?: string[]
  /** Routine ids parsed but not registered (disabled, or a non-cron schedule) with why. */
  skipped: Array<{ id: string; reason: string }>
  /** Cron jobs removed because their routine vanished, was disabled, or was superseded by a changed one. */
  removed: string[]
  /** Files that failed to parse/validate or register — collected, not fatal to the rest of the scan. */
  errors: Array<{ file: string; error: string }>
  /** Bindings resolved from enabled event routines; the reaction runner fires them. */
  eventBindings?: ResolvedEventBinding[]
  /** What the reaction wiring made live and refused for this pass, when a hook is installed. */
  reactions?: { active: string[]; refused: Array<{ bindingId: string; error: string }> }
}

export interface RoutineRegistrar {
  /**
   * Scan, validate, and reconcile cron jobs for every routine found. Safe to
   * call repeatedly. A routine whose job the scheduler refuses (e.g. an
   * unresolvable `target.agent.harness`) lands in `errors`, never aborting
   * the rest of the pass.
   */
  reconcile(opts?: { skipOnReconciled?: boolean }): Promise<ReconcileResult>
  /**
   * Re-parse one routine by id and fire its target immediately via
   * `dispatchTool` — bypasses the schedule AND the `enabled` flag, and
   * does not require `reconcile()` to have run first.
   */
  trigger(routineId: string): Promise<{ ok: boolean; summary: string }>
  /**
   * Turn an app routine on or off (`ref` is the host id `<appId>/<id>`): persists the choice
   * through `persistAppRoutineEnabled`, then reconciles so the cron job appears or goes away.
   * Also accepts an agent routine by its FULL name `agent:<cardKey>/<id>`: the person's consent
   * (bound to a fingerprint of its schedule, target and resolved workflow file) is stored, then the pass reconciles.
   * With `opts.fingerprint`, switching ON is refused unless it is the routine's current fingerprint (a `v1:` one, read before the
   * format moved to `v2:`, is stale). An app routine switched on is bound to its fingerprint the same way.
   * Throws `routine '<ref>' not found` for anything that is not one of those.
   */
  setAppRoutineEnabled(ref: string, enabled: boolean, opts?: { fingerprint?: string }): Promise<ReconcileResult>
  /** Routines known from the last `reconcile()` (parse errors excluded), with owner and source;
   *  `enabled` is the real state (an app or agent routine's is the person's choice). */
  list(): RoutineListEntry[]
  /**
   * Read-only scan of every routine source (workspace `.routines/`, installed
   * apps, agent cards) without reconciling: no cron job is created, updated or
   * deleted, no state is persisted, and `effectiveEnabled` reflects consent,
   * the file's `enabled` flag and an app's `routineState`. Optional on the
   * interface so older/mock registrars remain assignable; the daemon's
   * implementation always provides it.
   */
  inspect?(): Promise<RoutineInspectResult>
  /** Event bindings resolved by the last `reconcile()` (empty before the first call). */
  eventBindings(): ResolvedEventBinding[]
  /** True only when no read is under way and the last full read could read the apps: otherwise the owners below may be incomplete. */
  settled(): boolean
  /** Every app that may own this routine (`<appId>/<id>`): the union of what any read declared, any owner kept from before, and nothing less. */
  appsOfRoutine(ref: string): string[]
  /** Every app whose routine this job may have been made for, by job id (it outlives a rename or an edit of the job). */
  appsOfJob(jobId: string): string[]
  /** The routine id a job's label names (`routine:<id>`), whoever made the job. */
  routineOfJob(jobId: string): string | undefined
  /**
   * The installed app a job may act for: only the very job this registrar made for an app's routine (its id, not its label), and only while
   * its action is, field for field, what the routine's definition builds now. Anything else (an edited action, a renamed job) has no identity.
   */
  actingApp(job: { id: string; label?: string; schedule: string; timezone?: string; action: CronAction }): string | undefined
}

function scanRoutineFiles(routinesDir: string): Array<{ id: string; file: string }> {
  if (!existsSync(routinesDir)) return []
  const entries: Array<{ id: string; file: string }> = []
  for (const dirent of readdirSync(routinesDir, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue
    const file = join(routinesDir, dirent.name, "ROUTINE.md")
    if (existsSync(file)) entries.push({ id: dirent.name, file })
  }
  return entries
}

const appOfOwner = (owner: string | undefined): string | undefined => (owner?.startsWith("app:") ? owner.slice("app:".length) : undefined)

/** Stable content signature — used to decide whether an already-registered job needs delete+recreate. */
function actionSignature(schedule: ScheduleCronShape, action: CronAction): string {
  return JSON.stringify({ schedule, action })
}

export function createRoutineRegistrar(opts: {
  workspace: string
  /** Event registrations beyond the static host list (the events of installed apps). */
  hostEvents?: () => readonly HostEventRegistration[]
  cronScheduler: CronScheduler
  dispatchTool: (name: string, inputs: Record<string, unknown>) => Promise<unknown>
  workflowRegistry?: WorkflowRefOptions["registry"]
  /** Routines installed apps bring. Read on every pass, so an install or an
   *  uninstall followed by `reconcile()` registers or removes them. */
  appRoutines?: () => readonly AppRoutineSource[]
  /** Reads the routines agent cards declare (off until a person consents). `claimedFiles` are routine files
   *  the other sources already declare: a card entry naming one is ignored. Absent = no agent source. */
  agentRoutines?: (read: { claimedFiles: ReadonlySet<string>; knownCardOwners?: ReadonlyMap<string, string>; observeOnly?: boolean }) => Promise<AgentRoutineRead>
  /** Durable file with the person's consent to each agent routine (bound to schedule + target).
   *  Omit to keep it in memory only. */
  agentConsentPath?: string
  /** Whether a person turned an app routine on (host id `<appId>/<id>`).
   *  App routines register disabled whatever their file says; absent = never on. */
  appRoutineEnabled?: (hostId: string) => boolean
  /** Persist a person's choice for an app routine (host id `<appId>/<id>`); false when the host
   *  does not know that routine. Backs `setAppRoutineEnabled`. */
  persistAppRoutineEnabled?: (hostId: string, enabled: boolean) => boolean
  /** Durable file recording the ids that had a live job at the last pass, and the owner
   *  (source) of each. Omit to keep the state in memory only. */
  statePath?: string
  /** Called when one or more declared jobs were missing and got re-registered.
   *  Backs the "alert" half of missing-job detection; a no-op when unused. */
  onReRegistered?: (ids: readonly string[]) => void
  /** Called last on every reconcile; its return value is attached as `reactions`. */
  onReconciled?: (
    result: ReconcileResult,
  ) =>
    | Promise<{ active: string[]; refused: Array<{ bindingId: string; error: string }> } | void>
    | { active: string[]; refused: Array<{ bindingId: string; error: string }> }
    | void
}): RoutineRegistrar {
  const { workspace, cronScheduler, dispatchTool } = opts
  const routinesDir = join(workspace, ".routines")

  const warnedEventApp = new Set<string>()
  let lastParsed: ParsedRoutine[] = []
  /** routine id → the id of the job this registrar made or confirmed for it on its last pass. */
  const jobOfRoutine = new Map<string, string>()
  const appOfJobId = new Map<string, string>()
  let reading = false
  /** Reads under way (`reconcile`, `trigger`), and whether the last full pass could read the apps: `settled()` is true only for none and true. */
  let inFlight = 0
  let passed = false
  /** routine id → every owner any read declared for it, never emptied by a later or partial read. */
  const seenOwners = new Map<string, Set<string>>()
  const see = (id: string, owner: string): void => { const o = seenOwners.get(id) ?? new Set<string>(); o.add(owner); seenOwners.set(id, o) }
  let lastEventBindings: ResolvedEventBinding[] = []
  // Ids that had a job at the previous pass, and who owns each — durable when a statePath is set.
  const loaded = opts.statePath ? loadReconcilerState(opts.statePath) : { registered: new Set<string>(), owners: new Map<string, string>(), cardOwners: new Map<string, string>() }
  let knownRegistered = loaded.registered
  let knownOwners = loaded.owners
  let knownCardOwners: ReadonlyMap<string, string> = loaded.cardOwners
  const consents = loadAgentRoutineConsent(opts.agentConsentPath)
  // One reconcile or consent write at a time: a pass already running cannot revoke a consent written meanwhile.
  let exclusiveTail: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = exclusiveTail.then(fn, fn)
    exclusiveTail = run.then(() => undefined, () => undefined)
    return run
  }
  const verdictOf = (stored: string, p: ParsedRoutine): ReturnType<typeof compareConsent> =>
    p.fingerprint === undefined ? "same" : compareConsent(stored, p.fingerprint, p.legacyFingerprint ?? p.fingerprint)
  // Whether a person's consent covers the routine as it is now. An app routine is switched on with the app; its
  // fingerprint is bound on the first pass that sees it on (an older consent has none), unless a change revoked it.
  const consented = (p: ParsedRoutine): boolean => {
    const id = p.frontmatter.id
    const given = consents.consent.get(id)
    if (p.app) {
      if (opts.appRoutineEnabled?.(id) !== true) return false
      return given === undefined ? !consents.revoked.has(id) : verdictOf(given.fingerprint, p) !== "changed"
    }
    return given !== undefined && verdictOf(given.fingerprint, p) !== "changed"
  }
  // On: consented (a workspace routine: its own `enabled`), and not set `enabled: false` in its file. That flag only
  // pauses the routine: the consent is kept, and writing it back to true (or removing it) runs the same consent again.
  const isOn = (p: ParsedRoutine): boolean => (p.agent || p.app ? consented(p) : true) && p.frontmatter.enabled !== false

  const parseAll = async (readOpts: { recordSeen?: boolean; observeOnly?: boolean } = {}): Promise<{
    parsed: ParsedRoutine[]
    errors: ReconcileResult["errors"]
    invalidAgentRoutines: AgentRoutineRead["invalidEntries"]
    /** routine id -> owner, for every entry a source declares, valid or not. */
    declared: Map<string, string>
    /** Owners whose source could not be read this pass: their jobs are kept. */
    unreadable: Set<string>
    /** The app list itself could not be read: no app owner is known. */
    appsUnreadable: boolean
    /** The agent walk failed, or a card could not be read and its owner is unknown. */
    agentsUnreadable: boolean
    /** The app list could not be read: no app card was seen, so no `agent:app/` owner may be pruned. */
    appAgentsUnreadable: boolean
    /** agent card path -> owner after this read. */
    cardOwners: ReadonlyMap<string, string>
  }> => {
    const scanRegistry = opts.workflowRegistry
    let registry: ReturnType<NonNullable<WorkflowRefOptions["registry"]>> | undefined
    const workflowRegistry = scanRegistry ? { workflowRegistry: () => registry ??= scanRegistry() } : {}
    const parsed: ParsedRoutine[] = []
    const errors: ReconcileResult["errors"] = []
    const declared = new Map<string, string>()
    const unreadable = new Set<string>()
    const noteSeen = readOpts.recordSeen === false ? () => {} : see
    let appsUnreadable = false
    let scanned: Array<{ id: string; file: string }> = []
    try {
      scanned = scanRoutineFiles(routinesDir)
    } catch (err) {
      unreadable.add(WORKSPACE_OWNER)
      errors.push({ file: routinesDir, error: `routines folder not readable: ${err instanceof Error ? err.message : String(err)}` })
    }
    for (const { id, file } of scanned) {
      declared.set(id, WORKSPACE_OWNER); noteSeen(id, WORKSPACE_OWNER)
      let source: string
      try {
        source = readFileSync(file, "utf8")
      } catch (err) {
        unreadable.add(WORKSPACE_OWNER)
        errors.push({ file, error: err instanceof Error ? err.message : String(err) })
        continue
      }
      try {
        const manifest = parseRoutineManifest(source)
        // The cron label uses the file's own id, which may differ from the folder name (and contain `/`).
        declared.set(manifest.frontmatter.id, WORKSPACE_OWNER); noteSeen(manifest.frontmatter.id, WORKSPACE_OWNER)
        parsed.push({ file, frontmatter: manifest.frontmatter, owner: WORKSPACE_OWNER, ...workflowRegistry })
      } catch (err) {
        errors.push({ file, error: err instanceof Error ? err.message : String(err) })
      }
    }
    let apps: readonly AppRoutineSource[] = []
    try {
      apps = opts.appRoutines?.() ?? []
    } catch (err) {
      appsUnreadable = true
      errors.push({ file: "apps", error: `app routines not readable: ${err instanceof Error ? err.message : String(err)}` })
    }
    for (const app of apps) {
      const hostId = `${app.appId}/${app.id}`
      const owner = appOwner(app.appId)
      declared.set(hostId, owner); noteSeen(hostId, owner)
      let source: string
      try {
        source = readFileSync(app.file, "utf8")
      } catch (err) {
        unreadable.add(owner)
        errors.push({ file: app.file, error: `app routine '${hostId}': ${err instanceof Error ? err.message : String(err)}` })
        continue
      }
      try {
        const manifest = parseRoutineManifest(source)
        if (manifest.frontmatter.id !== app.id) {
          throw new Error(`routine file id '${manifest.frontmatter.id}' must equal the APP.md entry id '${app.id}'`)
        }
        const item: ParsedRoutine = { file: app.file, frontmatter: { ...manifest.frontmatter, id: hostId }, owner, app, ...workflowRegistry }
        Object.assign(item, fingerprintsOf(item))
        parsed.push(item)
      } catch (err) {
        errors.push({ file: app.file, error: `app routine '${hostId}': ${err instanceof Error ? err.message : String(err)}` })
      }
    }
    let agentsUnreadable = false
    let appAgentsUnreadable = false
    let cardOwners = knownCardOwners
    let invalidAgentRoutines: AgentRoutineRead["invalidEntries"] = new Map()
    if (opts.agentRoutines) {
      const canonical = (file: string): string => {
        try {
          return realpathSync(file)
        } catch {
          return resolve(file)
        }
      }
      const claimedFiles = new Set(parsed.map(p => canonical(p.file)))
      try {
        const read = await opts.agentRoutines({
          claimedFiles,
          knownCardOwners,
          ...(readOpts.observeOnly === true ? { observeOnly: true } : {}),
        })
        errors.push(...read.errors)
        cardOwners = read.cardOwners
        invalidAgentRoutines = read.invalidEntries
        for (const owner of read.unreadable) unreadable.add(owner)
        agentsUnreadable = read.walkFailed || read.unknownUnreadable
        appAgentsUnreadable = read.appAgentsUnreadable
        for (const entry of read.entries) {
          declared.set(entry.name, entry.owner); noteSeen(entry.name, entry.owner)
          const item: ParsedRoutine = { file: entry.file, frontmatter: { ...entry.frontmatter, id: entry.name }, owner: entry.owner, agent: entry, ...workflowRegistry }
          Object.assign(item, fingerprintsOf(item))
          parsed.push(item)
        }
      } catch (err) {
        agentsUnreadable = true
        errors.push({ file: "agents", error: `agent routines not readable: ${err instanceof Error ? err.message : String(err)}` })
      }
    }
    return { parsed, errors, invalidAgentRoutines, declared, unreadable, appsUnreadable, agentsUnreadable, appAgentsUnreadable, cardOwners }
  }

  const targetOptions = (p: ParsedRoutine): RoutineTargetOptions => {
    const workspaceRoot = p.agent?.root ?? p.app?.appDir ?? workspace
    const bundledWorkflows = p.agent?.bundledWorkflows ?? p.app?.workflows
    const appId = p.agent?.appId ?? p.app?.appId
    return {
      workspaceRoot,
      routineDir: dirname(p.file),
      ...(bundledWorkflows ? { bundledWorkflows } : {}),
      ...(p.workflowRegistry ? { registry: p.workflowRegistry } : {}),
      registryOwner: appId === undefined ? { workspace: workspaceRoot, includeCreated: !p.agent } : { appId },
    }
  }

  // Closed over the registrar, never called through `this`: a method handed to another module (`appsOfJob` of the lookup) keeps working detached.
  const appsOfRoutine = (ref: string): string[] => {
    const owners = [...(seenOwners.get(ref) ?? []), ...lastParsed.filter(p => p.frontmatter.id === ref).map(p => p.owner), ...(knownOwners.has(ref) ? [knownOwners.get(ref)] : [])]
    return [...new Set(owners.map(appOfOwner).filter((a): a is string => a !== undefined))]
  }

  const routineOfJob = (jobId: string): string | undefined => {
    if (reading) return undefined
    // The scheduler handed to the registrar may itself ask whose a job is (to hide its output): the label is read once, not again from there.
    reading = true
    try {
      const label = cronScheduler.get(jobId)?.label
      return label?.startsWith(JOB_LABEL_PREFIX) ? label.slice(JOB_LABEL_PREFIX.length) : undefined
    } finally { reading = false }
  }

  const appsOfJob = (jobId: string): string[] => {
    const made = appOfJobId.get(jobId)
    const ref = routineOfJob(jobId)
    return [...new Set([...(made !== undefined ? [made] : []), ...(ref !== undefined ? appsOfRoutine(ref) : [])])]
  }

  // Resolved exactly as the cron's target is: a workflow target is bound to the file it resolves to. The identity
  // a routine does not set is the one its cron job is created with.
  const fingerprintsOf = (p: ParsedRoutine): { fingerprint: string; legacyFingerprint: string } => {
    const derived = p.agent ? { kind: "agent", cardKey: p.agent.cardKey, agentId: p.agent.agentId } : { kind: "system" }
    let file: Parameters<typeof agentRoutineFingerprint>[1]
    try {
      const call = routineTargetToToolCall(p.frontmatter.target, p.frontmatter.id, targetOptions(p))
      const path = "workflow" in p.frontmatter.target && call.tool === "workflow_run_file" ? call.inputs.path : undefined
      file = typeof path === "string" ? workflowFileState(path) : undefined
    } catch (err) {
      p.targetError = err instanceof RoutineError ? err : new RoutineError("ROUTINE_INVALID", err instanceof Error ? err.message : String(err))
      file = "unresolved"
    }
    return { fingerprint: agentRoutineFingerprint(p.frontmatter, file, derived), legacyFingerprint: legacyRoutineFingerprint(p.frontmatter, file) }
  }

  const checkFingerprint = (ref: string, given: string | undefined, current: string): void => {
    if (given === undefined || given === current) return
    if (isStaleFingerprintFormat(given)) {
      throw new RoutineError("ROUTINE_FINGERPRINT_MISMATCH", `fingerprint mismatch for '${ref}': '${given.split(":")[0]}:' is an older fingerprint format (now ${current}); read routine_list again and switch on the version you reviewed`)
    }
    throw new RoutineError("ROUTINE_FINGERPRINT_MISMATCH", `fingerprint mismatch for '${ref}': the routine changed since you read it (now ${current}); read routine_list again and switch on the version you reviewed`)
  }

  return {
    reconcile: createReconcileGate(reconcileOpts => {
      // Counted before it is queued, so `settled()` is false from the moment a pass is asked for.
      inFlight++
      passed = false
      return exclusive(async () => {
        const { parsed, errors, declared, unreadable, appsUnreadable, agentsUnreadable, appAgentsUnreadable, cardOwners } = await parseAll()
        lastParsed = parsed

        const registered: string[] = []
        const reRegistered: string[] = []
        const skipped: ReconcileResult["skipped"] = []
        const removed: string[] = []
        const eventBindings: ResolvedEventBinding[] = []

        // routineId → existing job, from cron jobs this registrar owns (label prefix).
        const existingByRoutineId = new Map<string, ReturnType<CronScheduler["list"]>[number]>()
        for (const job of cronScheduler.list()) {
          if (job.label?.startsWith(JOB_LABEL_PREFIX)) {
            existingByRoutineId.set(job.label.slice(JOB_LABEL_PREFIX.length), job)
          }
        }

        const desiredIds = new Set<string>()
        // Jobs kept because their target no longer resolves: not re-registered, but still live and still owned.
        const heldIds = new Set<string>()
        let consentChanged = false

        for (const entry of parsed) {
          const { file, frontmatter } = entry
          const id = frontmatter.id
          if (entry.app && (frontmatter.schedule as { kind?: unknown } | undefined)?.kind === "event") {
            if (!warnedEventApp.has(id)) {
              warnedEventApp.add(id)
              console.warn(`[routine-registrar] app routine '${id}' has an event schedule; app routines only register cron schedules for now, so it stays inactive.`)
            }
            skipped.push({ id, reason: "app routine with an event schedule is not registered yet (cron only)" })
            continue
          }
          // An agent routine is on only with a person's consent for this very schedule, target, identity and workflow file,
          // whatever its card says; an app routine a person switched on is bound the same way. One that changed any of
          // them goes back off. An agent routine's target is resolved either way, so an unresolvable one is reported
          // (and an existing cron kept) rather than skipped unseen.
          if (entry.app && opts.appRoutineEnabled?.(id) !== true) {
            // Off with the app: nothing to bind (switched on again, it is bound to what it is then).
            if (consents.consent.delete(id)) consentChanged = true
          } else if (entry.agent || entry.app) {
            let given = consents.consent.get(id)
            if (entry.app && !given && !consents.revoked.has(id) && entry.fingerprint !== undefined && !entry.targetError) {
              // Switched on before app routines were bound (or by the app record only): bound to what it is now, still on.
              given = { fingerprint: entry.fingerprint, at: new Date().toISOString() }
              consents.consent.set(id, given)
              consentChanged = true
            } else if (entry.app && !given && !consents.revoked.has(id) && entry.targetError) {
              // Switched on before app routines were bound, but its target does not resolve: what it would run once it
              // resolves was never reviewed, so it is not bound to it. It stays off until a person switches it on again.
              consents.revoked.set(id, { at: new Date().toISOString(), reason: APP_UNBOUND_REASON })
              consentChanged = true
              const live = existingByRoutineId.get(id)
              if (live) {
                cronScheduler.delete(live.id)
                removed.push(live.id)
                existingByRoutineId.delete(id)
              }
            }
            let verdict = given ? verdictOf(given.fingerprint, entry) : "same"
            if (given && verdict === "upgrade") {
              // A `v1:` consent that still matches: rewritten as `v2:`, the routine stays on.
              consents.consent.set(id, { fingerprint: entry.fingerprint!, at: given.at })
              consentChanged = true
              verdict = "same"
            }
            if (given && verdict === "held") {
              // The target stopped resolving, but the live cron still runs a file: it must be the file that was consented to.
              const live = existingByRoutineId.get(id)
              const action = live?.action as { tool?: unknown; inputs?: { path?: unknown } } | undefined
              if (action?.tool === "workflow_run_file" && typeof action.inputs?.path === "string") {
                const consentedPart = given.fingerprint.split(":")[2]
                if (fingerprintFilePart(workflowFileState(action.inputs.path)) !== consentedPart) verdict = "changed"
              }
            }
            if (given && verdict === "changed") {
              const reason = "its schedule, its target, its identity or the file its target points to changed since it was switched on"
              consents.consent.delete(id)
              consents.revoked.set(id, { at: new Date().toISOString(), reason })
              consentChanged = true
              if (entry.app) {
                try {
                  opts.persistAppRoutineEnabled?.(id, false)
                } catch {
                  // The revoked entry keeps it off anyway.
                }
              }
              errors.push({ file, error: `${entry.agent ? "agent" : "app"} routine '${id}' switched off: ${reason}; switch it on again to run the new version` })
              // Deleted here, not left to the cleanup below: an unreadable entry elsewhere in the card keeps the owner's jobs.
              const live = existingByRoutineId.get(id)
              if (live) {
                cronScheduler.delete(live.id)
                removed.push(live.id)
                existingByRoutineId.delete(id)
              }
            }
            // Resolved for a routine that has consent or a live cron; an unconsented one adds no error to every pass.
            if (entry.agent && (consents.consent.has(id) || existingByRoutineId.has(id))) {
              try {
                routineTargetToToolCall(frontmatter.target, id, targetOptions(entry))
              } catch (err) {
                errors.push({ file, error: `agent routine '${id}': target does not resolve${existingByRoutineId.has(id) ? " (the existing cron job is kept)" : ""}: ${err instanceof Error ? err.message : String(err)}` })
              }
            }
          }
          // An app routine registers disabled whatever its file says: a person turns it on.
          if (!isOn(entry)) {
            const paused = (entry.agent || entry.app) && consented(entry)
            if (entry.app && consents.revoked.get(id)?.reason === APP_UNBOUND_REASON) {
              let why = "target does not resolve"
              try {
                routineTargetToToolCall(frontmatter.target, id, targetOptions(entry))
                why = "its target resolves now"
              } catch (err) {
                why = err instanceof Error ? err.message : String(err)
              }
              skipped.push({ id, reason: `app routine waiting for a person to switch it on with a target that resolves: ${why}` })
              continue
            }
            skipped.push({ id, reason: paused ? "enabled: false in its file (the consent is kept)" : entry.agent ? "agent routine, registered disabled" : entry.app ? "app routine, registered disabled" : "enabled: false" })
            continue
          }
          if (
            frontmatter.schedule &&
            typeof frontmatter.schedule === "object" &&
            (frontmatter.schedule as { kind?: unknown }).kind === "event"
          ) {
            let binding: ResolvedEventBinding
            try {
              const resolved = resolveRoutineEventBinding(frontmatter, opts.hostEvents?.())
              if (!resolved) {
                skipped.push({ id, reason: "schedule.kind 'event' did not resolve to a binding" })
                continue
              }
              binding = resolved
            } catch (err) {
              errors.push({
                file,
                error: `routine '${id}': event binding not resolved: ${err instanceof Error ? err.message : String(err)}`,
              })
              continue
            }
            eventBindings.push(binding)
            skipped.push({ id, reason: "schedule.kind 'event' resolved to a reaction binding; fired by the reaction runner" })
            continue
          }
          if (!isScheduleCron(frontmatter.schedule)) {
            const kind =
              frontmatter.schedule && typeof frontmatter.schedule === "object"
                ? String((frontmatter.schedule as { kind?: unknown }).kind ?? "unknown")
                : "unknown"
            skipped.push({ id, reason: `schedule.kind '${kind}' not yet supported by the runtime registrar; only 'cron' schedules a job and 'event' resolves a reaction` })
            continue
          }
          desiredIds.add(id)

          let call: RoutineDispatchTool
          try {
            call = routineTargetToToolCall(frontmatter.target, id, targetOptions(entry))
          } catch (err) {
            if (existingByRoutineId.has(id)) heldIds.add(id)
            skipped.push({ id, reason: err instanceof Error ? err.message : String(err) })
            continue
          }

          const schedule: ScheduleCronShape = {
            kind: "cron",
            cron: frontmatter.schedule.cron,
            ...(frontmatter.schedule.timezone ? { timezone: frontmatter.schedule.timezone } : {}),
          }
          const action: CronAction = { kind: "tool", tool: call.tool, inputs: call.inputs }
          const signature = actionSignature(schedule, action)

          const existing = existingByRoutineId.get(id)
          if (existing) {
            const existingSignature = actionSignature(
              { kind: "cron", cron: existing.schedule, ...(existing.timezone ? { timezone: existing.timezone } : {}) },
              existing.action,
            )
            if (existingSignature === signature) {
              // Unchanged — leave it alone.
              registered.push(id)
              jobOfRoutine.set(id, existing.id)
              if (entry.app) appOfJobId.set(existing.id, entry.app.appId)
              continue
            }
            cronScheduler.delete(existing.id)
            jobOfRoutine.delete(id)
            removed.push(existing.id)
          } else if (knownRegistered.has(id)) {
            // Declared last pass, no live job now: it vanished (lost file, manual
            // delete, a restart that dropped it). Record the heal so the daemon
            // can alert instead of silently pretending nothing happened.
            reRegistered.push(id)
          }

          try {
            const made = await cronScheduler.create({
              label: `${JOB_LABEL_PREFIX}${id}`,
              schedule: schedule.cron,
              ...(schedule.timezone ? { timezone: schedule.timezone } : {}),
              recurring: true,
              action,
              createdBy: entry.agent ? { kind: "agent", cardKey: entry.agent.cardKey, agentId: entry.agent.agentId } : { kind: "system" },
            })
            jobOfRoutine.set(id, made.id)
            if (entry.app) appOfJobId.set(made.id, entry.app.appId)
          } catch (err) {
            errors.push({
              file,
              error: `routine '${id}': cron job not registered: ${err instanceof Error ? err.message : String(err)}`,
            })
            continue
          }
          registered.push(id)
        }

        // A registrar-owned job whose routine no longer wants a schedule
        // (vanished, disabled, or a non-cron schedule now) gets removed, owner by
        // owner: a job whose owner's source could not be read this pass is kept.
        // An owner comes from the declaring source, else from the state; a job
        // with neither is deleted, unless it could be the job of an id we could not
        // see: the workspace scan failed or a workspace file was unreadable (its id
        // is unknown), or the app list threw. Then it is kept (the safe side) and
        // settled on a later pass. One unreadable app routine file does not
        // qualify: its host id is already declared, so the job is not this one's.
        const sourceUnreadable = (owner: string): boolean =>
          unreadable.has(owner) || (appsUnreadable && owner.startsWith("app:")) || (agentsUnreadable && owner.startsWith("agent:")) || (appAgentsUnreadable && owner.startsWith("agent:app/"))
        const keptJobs = new Map<string, string>()
        for (const [id, job] of existingByRoutineId) {
          if (desiredIds.has(id)) continue
          const owner = declared.get(id) ?? knownOwners.get(id)
          const keep = owner !== undefined ? sourceUnreadable(owner) : unreadable.has(WORKSPACE_OWNER) || appsUnreadable || agentsUnreadable || appAgentsUnreadable
          if (keep) {
            if (owner !== undefined) keptJobs.set(id, owner)
            continue
          }
          cronScheduler.delete(job.id)
          removed.push(job.id)
        }

        // An app routine no installed app declares any more and that can no longer be switched on (its app is uninstalled,
        // or its switch is off): its consent and its revoked entry go with it. One still switched on keeps them, so the
        // same id re-added with other content is revoked, not bound anew. Only after a pass that could read the app list.
        if (opts.appRoutines && !appsUnreadable) {
          for (const map of [consents.consent, consents.revoked]) {
            for (const name of [...map.keys()]) {
              if (!name.startsWith("agent:") && !declared.has(name) && opts.appRoutineEnabled?.(name) !== true) {
                map.delete(name)
                consentChanged = true
              }
            }
          }
        }

        lastEventBindings = eventBindings.slice()
        const nextOwners = new Map<string, string>(keptJobs)
        for (const id of registered) {
          const owner = declared.get(id)
          if (owner !== undefined) nextOwners.set(id, owner)
        }
        for (const id of heldIds) {
          const owner = declared.get(id)
          if (owner !== undefined) nextOwners.set(id, owner)
        }
        knownRegistered = new Set([...registered, ...heldIds, ...keptJobs.keys()])
        knownOwners = nextOwners
        knownCardOwners = cardOwners
        if (consentChanged) saveAgentRoutineConsent(opts.agentConsentPath, consents)
        if (opts.statePath) saveReconcilerState(opts.statePath, { registered: knownRegistered, owners: nextOwners, cardOwners: new Map(cardOwners) })
        if (reRegistered.length > 0 && opts.onReRegistered) {
          try {
            opts.onReRegistered(reRegistered)
          } catch (err) {
            console.warn(
              `[routine-registrar] onReRegistered failed: ${err instanceof Error ? err.message : String(err)}`,
            )
          }
        }
        const result: ReconcileResult = {
          registered,
          ...(reRegistered.length > 0 ? { reRegistered } : {}),
          skipped,
          removed,
          errors,
          eventBindings,
        }
        if (opts.onReconciled && reconcileOpts?.skipOnReconciled !== true) {
          try {
            const reactions = await opts.onReconciled(result)
            if (reactions !== undefined) result.reactions = reactions
          } catch (err) {
            console.warn(
              `[routine-registrar] onReconciled failed: ${err instanceof Error ? err.message : String(err)}`,
            )
          }
        }
        // Known owners need a pass that could read the apps: after one that could not, the lookups stay closed.
        passed = !(appsUnreadable || appAgentsUnreadable)
        return result
      }).finally(() => { inFlight-- })
    }),
    async setAppRoutineEnabled(ref, enabled, setOpts) {
      if (ref.startsWith("agent:")) {
        // Looked up by the full name, never split: the routine id may contain `/`.
        await exclusive(async () => {
          const { parsed, invalidAgentRoutines } = await parseAll()
          const found = parsed.find(p => p.agent && p.frontmatter.id === ref)
          // Withdrawing consent works even when the card is unreadable or gone (its cron is kept or its consent is
          // kept for a comeback, so the person must be able to end both): only an unknown name is an error.
          if (!found && (enabled || !(consents.consent.has(ref) || consents.revoked.has(ref)))) {
            const invalid = invalidAgentRoutines.get(ref)
            if (invalid !== undefined) throw new RoutineError("ROUTINE_INVALID", `routine '${ref}': ${invalid}`)
            throw new RoutineError("ROUTINE_NOT_FOUND", `routine '${ref}' not found: no agent card declares it`)
          }
          if (enabled && found) {
            const current = found.fingerprint!
            checkFingerprint(ref, setOpts?.fingerprint, current)
            if (found.targetError) throw new RoutineError(found.targetError.code, `routine '${ref}': its target does not resolve: ${found.targetError.message}`)
            consents.consent.set(ref, { fingerprint: current, at: new Date().toISOString() })
          } else {
            consents.consent.delete(ref)
            if (!found) for (const job of cronScheduler.list()) if (job.label === `${JOB_LABEL_PREFIX}${ref}`) cronScheduler.delete(job.id)
          }
          consents.revoked.delete(ref)
          saveAgentRoutineConsent(opts.agentConsentPath, consents)
        })
        return this.reconcile()
      }
      const known = (opts.appRoutines?.() ?? []).some(a => `${a.appId}/${a.id}` === ref)
      if (!known) throw new RoutineError("ROUTINE_NOT_FOUND", `routine '${ref}' not found: only a routine an installed app declares can be switched`)
      await exclusive(async () => {
        // Switching on binds the app routine to what it is now (or to the fingerprint the person read, if it still is),
        // so it needs a routine that reads and a target that resolves, as for an agent routine.
        let current: string | undefined
        if (enabled) {
          const found = (await parseAll()).parsed.find(p => p.app && p.frontmatter.id === ref)
          if (!found?.fingerprint) throw new RoutineError("ROUTINE_INVALID", `routine '${ref}': its routine file could not be read or is not valid, so there is nothing to switch on`)
          current = found.fingerprint
          checkFingerprint(ref, setOpts?.fingerprint, current)
          if (found.targetError) throw new RoutineError(found.targetError.code, `routine '${ref}': its target does not resolve: ${found.targetError.message}`)
        }
        if (!opts.persistAppRoutineEnabled?.(ref, enabled)) throw new RoutineError("ROUTINE_NOT_FOUND", `routine '${ref}' not found: only a routine an installed app declares can be switched`)
        consents.consent.delete(ref)
        if (current !== undefined) consents.consent.set(ref, { fingerprint: current, at: new Date().toISOString() })
        consents.revoked.delete(ref)
        saveAgentRoutineConsent(opts.agentConsentPath, consents)
      })
      return this.reconcile()
    },

    async trigger(routineId) {
      inFlight++
      let read: Awaited<ReturnType<typeof parseAll>>
      try { read = await parseAll() } catch (err) { passed = false; throw err } finally { inFlight-- }
      // A read can only close what is known, never open it: a readable one leaves `passed` to the next full pass.
      if (read.appsUnreadable || read.appAgentsUnreadable) passed = false
      const { parsed, errors } = read
      lastParsed = parsed
      const found = parsed.find(p => p.frontmatter.id === routineId)
      if (!found) {
        const invalid = read.invalidAgentRoutines.get(routineId)
        if (invalid !== undefined) throw new RoutineError("ROUTINE_INVALID", `routine '${routineId}': ${invalid}`)
        const parseError = errors.find(e => e.file.includes(`/${routineId}/`))
        throw new RoutineError(
          parseError || read.declared.has(routineId) ? "ROUTINE_INVALID" : "ROUTINE_NOT_FOUND",
          parseError
            ? `routine '${routineId}' failed to parse: ${parseError.error}`
            : `routine '${routineId}' not found`,
        )
      }
      // A trigger must not run an agent or app routine that is off, or that changed since it was switched on.
      if ((found.agent || found.app) && !consented(found)) {
        throw new RoutineError("ROUTINE_INVALID", `routine '${routineId}' is an ${found.agent ? "agent" : "app"} routine that is switched off; switch it on with routine_set_enabled first`)
      }
      const call = routineTargetToToolCall(found.frontmatter.target, routineId, targetOptions(found))
      const result = await fireByHand(() => dispatchTool(call.tool, call.inputs))
      const r = result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined
      const text = (r?.content ?? []).map(c => c.text ?? "").join("\n").trim()
      const ok = !r?.isError
      return { ok, summary: text || (ok ? `tool '${call.tool}' ok` : `tool '${call.tool}' failed`) }
    },

    list() {
      return lastParsed.map(p => ({
        ...p.frontmatter,
        enabled: isOn(p),
        owner: p.owner,
        source: p.agent ? "agent" : p.app ? "app" : "workspace",
        ...((p.agent || p.app) && p.fingerprint !== undefined ? { fingerprint: p.fingerprint } : {}),
        ...((p.agent || p.app) && consents.revoked.has(p.frontmatter.id) ? { consentRevoked: consents.revoked.get(p.frontmatter.id)!.reason } : {}),
        ...((p.agent || p.app) && p.frontmatter.enabled === false && consented(p) ? { pausedByFile: true as const } : {}),
      }))
    },

    inspect() {
      inFlight++
      return exclusive(async () => {
        const { parsed, errors } = await parseAll({ recordSeen: false, observeOnly: true })
        const routines: RoutineInspectEntry[] = parsed.map(p => {
          const effectiveEnabled = isOn(p)
          let targetCall: RoutineDispatchTool | undefined
          let targetError: string | undefined
          try {
            targetCall = routineTargetToToolCall(p.frontmatter.target, p.frontmatter.id, targetOptions(p))
          } catch (err) {
            targetError = err instanceof Error ? err.message : String(err)
          }
          return {
            ...p.frontmatter,
            enabled: effectiveEnabled,
            effectiveEnabled,
            owner: p.owner,
            source: p.agent ? "agent" : p.app ? "app" : "workspace",
            ...(p.app ? { appId: p.app.appId } : {}),
            ...((p.agent || p.app) && p.fingerprint !== undefined ? { fingerprint: p.fingerprint } : {}),
            ...((p.agent || p.app) && consents.revoked.has(p.frontmatter.id)
              ? { consentRevoked: consents.revoked.get(p.frontmatter.id)!.reason }
              : {}),
            ...((p.agent || p.app) && p.frontmatter.enabled === false && consented(p) ? { pausedByFile: true as const } : {}),
            file: p.file,
            ...(targetCall ? { targetCall } : {}),
            ...(targetError ? { targetError } : {}),
          }
        })
        return { routines, errors: errors.map(e => ({ ...e })) }
      }).finally(() => {
        inFlight--
      })
    },

    eventBindings() {
      return lastEventBindings.slice()
    },

    settled() {
      return passed && inFlight === 0
    },

    appsOfRoutine,

    routineOfJob,

    appsOfJob,

    actingApp(job) {
      if (!job.label?.startsWith(JOB_LABEL_PREFIX)) return undefined
      const id = job.label.slice(JOB_LABEL_PREFIX.length)
      if (jobOfRoutine.get(id) !== job.id) return undefined
      const found = lastParsed.find(p => p.frontmatter.id === id)
      if (!found?.app) return undefined
      try {
        const call = routineTargetToToolCall(found.frontmatter.target, id, targetOptions(found))
        const schedule: ScheduleCronShape = { kind: "cron", cron: job.schedule, ...(job.timezone ? { timezone: job.timezone } : {}) }
        const built: CronAction = { kind: "tool", tool: call.tool, inputs: call.inputs }
        return actionSignature(schedule, job.action) === actionSignature(schedule, built) ? found.app.appId : undefined
      } catch { return undefined }
    },
  }
}
