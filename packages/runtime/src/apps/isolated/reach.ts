/**
 * The other doors of an app served on its own origin: the MCP tools that take an app id and the routes that reach an app outside
 * `/apps/` (`http/edge.ts` judges the routes under `/apps/`).
 *
 * One context, one function. The HTTP server records where a request came from (`runWithReach`, next to the caller proof); the tool
 * wrapper (`operator-proof/reserved-acts.ts`) and the A2A route call `isolatedAppRefusal` at the point where the target app is named,
 * before anything is created, detached or started. A job keeps the decision taken when it started.
 *
 * Rule, for an app that is served on its own origin:
 *  1. a browser `Origin` is present: only the app's own origin passes, whatever the proof (a page never speaks for an operator or a
 *     session);
 *  2. no `Origin`: a proven operator or a proven session passes (an app token, a claim, a scope or a device does not). A session
 *     that belongs to an app, itself or through a session that launched it, passes for that app only. The app's own agent also passes
 *     for what the app's `requires.apps` named when it was installed, and for nothing else of the other app (`granted`): the tools,
 *     judged where they are registered, and the workflows, which `app_call` checks;
 *  3. no request at all (an internal call): only the app itself, as the owner of the run the call belongs to;
 *     the session of an app that came through its own access (`apps/door`) passes for that app only;
 *  4. a step of a run never inherits the request that started it.
 * One refusal, with one stable code.
 */

import { AsyncLocalStorage } from "node:async_hooks"
import type { IncomingMessage } from "node:http"
import { readFrontMatter } from "@agentproto/manifest/front-matter"
import { readFile } from "node:fs/promises"
import { join as joinPath, resolve as resolvePath } from "node:path"

import { agentAppIn, isKnownIn, appsOfWorkflowIn, appsOfDirIn, appOfRunIn, canonicalOf, isRequiredPanel, isolatedIdsOf, settingIdsOf, sameFolder, isolationInvalid, isolatedTargetOf, ownOrigin, type IsolationInput } from "../../http/edge.js"
import { appUiToolId } from "../ui-apps.js"
import { expandAppDataPlanPath } from "../data-plan.js"
import { appMarkerFileExists, readAppDataMarkerAt } from "../data-markers.js"
import { alsoOutsideProof, currentCallerProof } from "../../operator-proof/context.js"
import { currentRunApp, inRunStep } from "../../orchestration/run-launchers-context.js"
import { appChainOf, type AppChain } from "../session-refusals/lookup.js"
import { secretRefusal } from "../../access/protected-files.js"

interface Reach {
  /** The browser `Origin` of the request, when it carried one. */
  readonly origin: string | undefined
  /** The port the request arrived on. */
  readonly port: number | undefined
}

const storage = new AsyncLocalStorage<Reach>()
// What outlives the request that asked for it (`outsideProof`) leaves the request's reach at the same place.
alsoOutsideProof(fn => storage.exit(fn))

/** Run `fn` as everything one HTTP request goes on to do. */
export function runWithReach<T>(req: IncomingMessage, fn: () => T): T {
  const o = req.headers.origin
  return storage.run({ origin: typeof o === "string" && o !== "" ? o : undefined, port: req.socket?.localPort }, fn)
}

/** True inside what an HTTP request goes on to do; false for a timer or a boot-time job. */
export const inRequest = (): boolean => storage.getStore() !== undefined

let installed: IsolationInput | undefined
/**
 * Whether any app of the operator's setting is served on its own origin (or the setting is unreadable, which closes every app). A required
 * panel does not count: it cannot be installed and has no data, routine or workflow, so it gives no reason to close on doubt.
 */
export const anyIsolated = (): boolean => settingIdsOf(installed).length > 0 || isolationInvalid(installed)
/** Whether two ids name the same app. */
export const sameApp = (a: string, b: string): boolean => canonicalOf(installed, a) === canonicalOf(installed, b)
/** Whether this app is served on its own origin under the setting the daemon booted with. */
export const isIsolatedApp = (appId: string): boolean => isolatedTargetOf(installed, appId) !== undefined
/** The daemon's reading of `apps.isolated`, set once at boot. Returns a function that puts back what was there. */
export function installIsolation(input: IsolationInput | undefined): () => void {
  const before = installed
  installed = input
  // Only what is still this installation is put back: a second gateway of the same process keeps its own.
  return () => { if (installed === input) installed = before }
}

export const APP_ISOLATED_CODE = "app_isolated"
export interface DoorRefusal { code: typeof APP_ISOLATED_CODE; message: string }
const refusal = (): DoorRefusal => ({ code: APP_ISOLATED_CODE, message: "this app is served on its own address; open it there" })

/** The apps behind the proven session that makes this call; undefined for a session of no app and for any other caller. */
function appsBehindCaller(): AppChain | undefined {
  const proof = currentCallerProof()
  if (proof?.kind !== "session") return undefined
  const chain = appChainOf(proof.sessionId)
  return chain.apps.length > 0 || chain.doubtful ? chain : undefined
}
/** True when this call is made by the session of an app and an app is isolated: what it does not reach is then not told from what does not exist. */
export const isAppSessionCall = (): boolean => anyIsolated() && appsBehindCaller() !== undefined
/** The session's own app, when every session behind the call is that app's: the only one `requires.apps` speaks for. */
const appThatDeclares = (c: AppChain): string | undefined => (c.own !== undefined && !c.doubtful && c.apps.every(a => sameApp(a, c.own!)) ? c.own : undefined)
/** Its own app; for a session that names none, the one app of the sessions that launched it. */
const ownAppOf = (c: AppChain): string | undefined => c.own ?? (c.apps.every(a => sameApp(a, c.apps[0]!)) ? c.apps[0] : undefined)

/** The answer to the session of an app, the same whether the other app is isolated or not installed. */
const appSessionRefused: DoorRefusal = {
  code: APP_ISOLATED_CODE,
  message: "a session of an app reaches that app. A tool or a workflow of another app opens to the app's own agent when the app's manifest names it in `requires.apps[].tools` or `requires.apps[].workflows` and the app is installed with it",
}

/**
 * Undefined when `appId` may be reached from here, the refusal when it may not. `always` refuses even a proven operator (`app_tunnel`).
 * `granted`: the session's own app declares what is called in its `requires.apps`; it says nothing for any other caller.
 */
export function isolatedAppRefusal(appId: string, opts: { always?: boolean; repair?: boolean; granted?: boolean } = {}): DoorRefusal | undefined {
  const input = installed
  const target = isolatedTargetOf(input, appId)
  if (target === undefined) return undefined
  if (opts.always === true) return refusal()
  // A setting that could not be read closes every app to every caller, except the verbs that let the operator put it right.
  if ("invalid" in target) return opts.repair === true && storage.getStore()?.origin === undefined && currentCallerProof()?.kind === "operator" ? undefined : refusal()
  // A step of a run answers for the run, never for the request that started it.
  const inStep = inRunStep()
  const run = currentRunApp()
  if (inStep) return run !== undefined && canonicalOf(input, run) === canonicalOf(input, appId) ? undefined : refusal()
  const reach = storage.getStore()
  if (reach === undefined) return refusal()
  if (reach.origin !== undefined) return reach.port !== undefined && reach.origin === ownOrigin(target.listed, reach.port) ? undefined : refusal()
  const proof = currentCallerProof()
  if (proof?.kind === "app") return sameApp(proof.appId, appId) ? undefined : refusal()
  if (proof?.kind === "session") {
    const chain = appsBehindCaller()
    if (chain === undefined) return undefined
    const own = chain.doubtful ? undefined : ownAppOf(chain)
    return own !== undefined && (sameApp(own, appId) || (opts.granted === true && appThatDeclares(chain) !== undefined)) ? undefined : appSessionRefused
  }
  return proof?.kind === "operator" ? undefined : refusal()
}

/**
 * May a package that carries this id be installed (or reinstalled) from here? Judged once the manifest is read and before anything is
 * written, by `performInstall`, the one function every install goes through.
 *  - a panel that must be served on its own origin is never taken by an installed app, not even by the operator;
 *  - an app served on its own origin is replaced by a proven operator with no `Origin` only; with no request at all (a repair at boot),
 *    only from the folder it is already installed from.
 */
export function installRefusal(appId: string, dir: string, installedDir: string | undefined): string | undefined {
  const input = installed
  if (isRequiredPanel(input, appId)) return `${APP_ISOLATED_CODE}: this id belongs to a panel served on its own address; an installed app cannot take it`
  const target = isolatedTargetOf(input, appId)
  if (target === undefined) return undefined
  const reach = storage.getStore()
  const ok = reach === undefined
    ? installedDir !== undefined && sameFolder(installedDir, dir)
    : reach.origin === undefined && currentCallerProof()?.kind === "operator"
  return ok ? undefined : `${APP_ISOLATED_CODE}: this app is served on its own address; it is installed or updated by an operator, not from a page`
}

/** The `id` (and `version`) the manifest of `dir` declares, read from its frontmatter with the parser the loader uses and without loading anything (nothing is built or written to do it). */
export async function manifestIdentityOf(dir: string): Promise<{ id: string; version?: string } | undefined> {
  try {
    const data = readFrontMatter(await readFile(joinPath(dir, ".agentproto", "APP.md"), "utf8")).data as { id?: unknown; version?: unknown }
    if (typeof data.id !== "string" || data.id === "") return undefined
    return { id: data.id, ...(typeof data.version === "string" && data.version.trim() !== "" ? { version: data.version.trim() } : {}) }
  } catch { return undefined }
}
const manifestIdOf = async (dir: string): Promise<string | undefined> => (await manifestIdentityOf(dir))?.id
/** The install refusal judged on the id the manifest declares, before the package's UI is built or anything else is done for it. */
export async function earlyInstallRefusal(dir: string, installedDirOf: (id: string) => string | undefined): Promise<string | undefined> {
  // An app's folder is read and served: one that holds a secret of this host is not an app.
  const secret = secretRefusal(dir)
  if (secret !== undefined) return secret
  const id = await manifestIdOf(dir)
  if (id !== undefined) return installRefusal(id, dir, installedDirOf(id))
  // A manifest that cannot be read, or names no id, is not judged on a name: while an app is isolated only a proven operator with no `Origin` goes on to build it.
  if (!anyIsolated()) return undefined
  return storage.getStore()?.origin === undefined && storage.getStore() !== undefined && currentCallerProof()?.kind === "operator" ? undefined : `${APP_ISOLATED_CODE}: this package's manifest cannot be read, and an app is served on its own address; it is installed by an operator, not from a page`
}

/** Where a tool takes its app from, or why it needs none. Every tool that takes an app id is here (a test walks the real list). */
export type Door =
  | { readonly apps: (args: Record<string, unknown>) => readonly string[]; readonly always?: boolean; readonly unknownFromPage?: boolean; readonly repair?: boolean }
  | { readonly public: string }

const str = (v: unknown): string[] => (typeof v === "string" && v !== "" ? [v] : [])
const appId = (a: Record<string, unknown>): string[] => str(a.appId)
const fromRun = (a: Record<string, unknown>): string[] => { const id = appOfRunIn(installed, String(a.appRunId ?? "")); return id === undefined ? [] : [id] }
const fromDir = (a: Record<string, unknown>): string[] => (typeof a.dir === "string" ? [...appsOfDirIn(installed, a.dir)] : [])
const fromPurge = (a: Record<string, unknown>): string[] => {
  try {
    const raw = String(a.path ?? "")
    const target = resolvePath(raw.startsWith("~") ? expandAppDataPlanPath(raw) : raw)
    const marker = appMarkerFileExists(target) ? readAppDataMarkerAt(target) : undefined
    return marker === undefined ? [] : [marker.appId]
  } catch { return [] }
}
let runApp: ((runId: string) => string | undefined) | undefined
/** How a workflow run names the app it belongs to; set once at boot by the daemon, which owns the runner. */
export function installRunApps(fn: ((runId: string) => string | undefined) | undefined): () => void { const before = runApp; runApp = fn; return () => { if (runApp === fn) runApp = before } }
/** The app a workflow run belongs to, as the daemon's runner names it; undefined for a run with none, or one it does not know (or no runner installed). */
export const appOfWorkflowRun = (runId: string): string | undefined => runApp?.(runId)
/** The refusal for something whose owner is not known: it stands for every app of the setting. Undefined when no app is isolated. */
export function unknownOwnerRefusal(): DoorRefusal | undefined {
  for (const id of everyIsolated()) { const r = isolatedAppRefusal(id); if (r) return r }
  return undefined
}
const fromWorkflowRun = (a: Record<string, unknown>): string[] => { if (runApp === undefined) return everyIsolated(); const id = runApp(String(a.runId ?? "")); return id === undefined ? [] : [id] }
// A run named for an app, or one a workflow file inside an app's folder starts, takes that app's authority: judged on every app it names.
const fromWorkflowStart = (a: Record<string, unknown>): string[] => [...appId(a), ...(typeof a.workflowId === "string" ? appsOfWorkflowIn(installed, a.workflowId) : [])]
const fromWorkflowFile = (a: Record<string, unknown>): string[] => [...appId(a), ...(typeof a.path === "string" ? appsOfDirIn(installed, a.path) : [])]
export interface RoutineLookup { appsOfRoutine(ref: string): string[]; appsOfJob(jobId: string): string[]; routineOfJob(jobId: string): string | undefined; settled(): boolean; /** The job as the scheduler holds it, for `jobOwnerUnknown`. */ jobOf(jobId: string): { createdBy?: { kind: string }; label?: string } | undefined }
let routines: RoutineLookup | undefined
/** How the daemon names the app a routine or a job was made for (the registrar's, never read from a name); returns a function that puts back what was there. */
export function installRoutines(r: RoutineLookup | undefined): () => void { const before = routines; routines = r; return () => { if (routines === r) routines = before } }
// Until the registrar's first pass has finished a job's app may not be known: every isolated app is then judged.
// Not installed, or not settled: the owners are not known, and the doubt closes for every isolated app.
// An id is also read for what it says: `<appId>/…` of an isolated app names that app. A source more only ever closes.
const namedByRef = (ref: string): string[] => (isolationInvalid(installed) ? [""] : [...isolatedIdsOf(installed)].filter(id => ref.startsWith(`${id}/`)))
/** Every app that may own a routine: what the registrar knows, and what the id itself says. */
export const routineApps = (l: Pick<RoutineLookup, "appsOfRoutine">, ref: string): string[] => [...new Set([...l.appsOfRoutine(ref), ...namedByRef(ref)])]
/** The same for a job: its own record, and the routine its label names. */
export const jobApps = (l: Pick<RoutineLookup, "appsOfJob" | "routineOfJob">, jobId: string): string[] => {
  const ref = l.routineOfJob(jobId)
  return [...new Set([...l.appsOfJob(jobId), ...(ref !== undefined ? namedByRef(ref) : [])])]
}
// Not installed, or not settled: the owners are not known, and the doubt closes for every isolated app.
const orEvery = (known: string[]): string[] => (routines === undefined || !routines.settled() ? [...new Set([...known, ...everyIsolated()])] : known)
const fromRoutineRef = (a: Record<string, unknown>): string[] => { const ref = String(a.ref ?? ""); return orEvery(routines ? routineApps(routines, ref) : []) }
/**
 * The one definition of "the job's owner is not known": no job record while the registrar has not finished its first pass; a job the system made whose label
 * no longer reads `routine:` (renamed, so the registrar's link to its app is gone); a `routine:` job the registrar has not settled yet. The output read and the change are both judged on it.
 */
export const jobOwnerUnknown = (job: { createdBy?: { kind: string }; label?: string } | undefined, settled: boolean): boolean => {
  if (job === undefined) return !settled
  if (job.createdBy?.kind !== "system") return false
  return job.label?.startsWith("routine:") ? !settled : true
}
const appsOfJobId = (id: string): string[] => {
  const known = routines ? jobApps(routines, id) : []
  return orEvery(routines !== undefined && known.length === 0 && jobOwnerUnknown(routines.jobOf(id), routines.settled()) ? [...known, ...everyIsolated()] : known)
}
// `id` is an alias of `jobId`: a call that gives both is judged on both.
const fromJobId = (a: Record<string, unknown>): string[] => {
  const ids = [a.jobId, a.id].filter(id => id !== undefined)
  return [...new Set((ids.length > 0 ? ids : [""]).flatMap(id => appsOfJobId(String(id))))]
}
// "Every app": each one of the setting, or the closed setting itself when it cannot be read (a required panel is not an app to close on doubt).
export const everyIsolated = (): string[] => (isolationInvalid(installed) ? [""] : [...settingIdsOf(installed)])
const SCHEDULE = "schedules or reads a job; the job runs later with no request behind it, and a tool or an app it names is judged then"
const DEFINITIONS = "reads workflow definitions (a name, a source, the steps); a session of an app only sees those of its own app, and no data of an app is returned"
const READ = "lists or describes apps; the existence of an app is not a secret and nothing of its data is returned"

export const APP_DOORS: Readonly<Record<string, Door>> = {
  app_tool_call: { apps: appId },
  app_call: { apps: a => [...appId(a), ...str(a.callerAppId)] },
  app_modules: { apps: appId },
  app_module_call: { apps: a => [...appId(a), ...str(a.callerAppId)] },
  app_data_list: { apps: appId }, app_data_read: { apps: appId }, app_data_write: { apps: appId },
  app_data_migrate: { apps: appId }, app_data_relocate: { apps: appId },
  // The retired folder belongs to the app its marker names. A folder with none, or one that is not readable, is refused to a page while any app is isolated.
  app_data_purge: { apps: fromPurge, unknownFromPage: true },
  app_external_list: { apps: appId }, app_external_read: { apps: appId },
  app_link_mint: { apps: appId },
  app_apply: { apps: appId }, app_unapply: { apps: appId, repair: true }, app_uninstall: { apps: appId, repair: true }, app_resync: { apps: appId },
  app_setup_run: { apps: appId }, app_setup_status: { apps: appId },
  app_run: { apps: appId }, app_status: { apps: fromRun }, app_stop: { apps: fromRun, repair: true },
  app_state_get: { apps: appId }, app_state_list: { apps: appId }, app_state_append: { apps: appId },
  app_artifact_get: { apps: appId }, app_skill_get: { apps: appId },
  app_updates: { apps: appId }, approval_request: { apps: appId },
  device_offer: { apps: a => (a.apps === "*" ? everyIsolated() : Array.isArray(a.apps) ? a.apps.flatMap(str) : []) },
  app_tunnel: { apps: fromDir, always: true },
  run_events: { apps: fromWorkflowRun },
  review_status: { public: "the run id here names a code-review run of the review ledger, not a workflow run, and no app's data is read or started" }, review_cancel: { public: "the run id here names a code-review run of the review ledger, not a workflow run, and no app's data is read or started" }, review_export: { public: "the run id here names a code-review run of the review ledger, not a workflow run, and no app's data is read or started" }, review_pr: { public: "the run id here names a code-review run of the review ledger, not a workflow run, and no app's data is read or started" },
  agentproto_reviews: { public: "the run id here names a code-review run of the review ledger, not a workflow run, and no app's data is read or started" },
  run_request_input: { public: "called from inside a session a workflow step spawned: it records a request for input on that session's own run, judged where the step started" },
  workflow_start: { apps: fromWorkflowStart }, workflow_run_file: { apps: fromWorkflowFile },
  workflow_status: { apps: fromWorkflowRun }, workflow_artifact_get: { apps: fromWorkflowRun }, workflow_publish: { apps: fromWorkflowRun },
  workflow_cancel: { apps: fromWorkflowRun }, workflow_retry: { apps: fromWorkflowRun }, workflow_escalation_resolve: { apps: fromWorkflowRun },
  workflow_definition_list: { public: DEFINITIONS }, workflow_definition_get: { public: DEFINITIONS },
  workflow_list: { public: "lists runs; those of an app served on its own origin are left out for a caller that may not reach it (hideIsolatedRuns)" },
  cron_create: { public: SCHEDULE }, cron_update: { apps: fromJobId }, cron_delete: { apps: fromJobId }, cron_get: { public: SCHEDULE }, cron_list: { public: SCHEDULE }, cron_run: { public: SCHEDULE }, cron_runs: { public: SCHEDULE },
  routine_list: { public: SCHEDULE }, routine_reconcile: { public: SCHEDULE }, routine_set_enabled: { apps: fromRoutineRef }, routine_trigger: { public: SCHEDULE },
  app_install: { public: "installs from a source and names no installed app; reserved to the operator" },
  app_install_plan: { public: "computes a list from catalog entries and, for a folder, the app header found there; it names apps that may not be installed and returns nothing of an installed app's data; installing is another tool" },
  app_install_plan_apply: { public: "installs the apps of a plan and names no installed app; reserved to the operator" },
  app_provision: { apps: a => [...appId(a), ...fromDir(a)] },
  app_catalog: { public: READ }, app_list: { public: READ }, app_list_applied: { public: READ },
  app_session_events: { public: "reads a session of the daemon, not an app" },
  app_session_tree: { public: "reads sessions of the daemon, not an app" },
  mcp_app_tool_call: { public: "calls a server a session mounted, not an app of this daemon" },
  mcp_app_ui_index: { public: "lists the screens of a server a session mounted, not an app of this daemon" },
  mcp_app_ui_read: { public: "reads a screen of a server a session mounted, not an app of this daemon" },
  mcp_imported_list: { public: "lists imported MCP servers, not apps" }, mcp_imported_remove: { public: "removes an imported MCP server, not an app" },
  mcp_imported_status: { public: "reads the state of imported MCP servers, not apps" }, mcp_imported_tool_list: { public: "lists the tools of an imported MCP server, not of an app" },
  mcp_login_start: { public: "connects an imported MCP server, not an app" }, mcp_login_complete: { public: "finishes the connection of an imported MCP server, not an app" },
  mcp_login_cancel: { public: "cancels the connection of an imported MCP server, not an app" },
  mcp_imported_call: { public: "calls an imported MCP server; anything it calls back is a request of its own, judged where it arrives" },
  created_tool_call: { public: "runs a tool the operator created; anything it calls back is a request of its own, judged where it arrives" },
  desktop_conversation_ask: { public: "`app` names a desktop chat client, not an installed app" },
  desktop_conversation_create: { public: "`app` names a desktop chat client, not an installed app" },
  desktop_conversation_list: { public: "`app` names a desktop chat client, not an installed app" },
  desktop_conversation_read: { public: "`app` names a desktop chat client, not an installed app" },
  agent_start: { public: "`appServe` is a spawn option of the session, not an app id to reach" },
}

/**
 * The screen of an app (`app_ui_<slug>`, and the `ui://app_ui_<slug>/view` resource): the shell can carry an embed token, and a page
 * that opens and then fails on every call is worse than a clear refusal. Judged on every isolated app whose tool id this is.
 */
export function isolatedPanelRefusal(toolId: string): DoorRefusal | undefined {
  if (!toolId.startsWith("app_ui_")) return undefined
  for (const id of isolatedIdsOf(installed)) {
    if (appUiToolId(id) === toolId) { const r = isolatedAppRefusal(id); if (r) return r }
  }
  return isolationInvalid(installed) ? isolatedAppRefusal("") ?? refusal() : undefined
}

/** The refusal for one tool call, or undefined. Tools not in the table are not doors. */
export function appDoorRefusal(tool: string, args: unknown): DoorRefusal | undefined {
  const panel = isolatedPanelRefusal(tool)
  if (panel) return panel
  const door = APP_DOORS[tool]
  if (door === undefined || "public" in door) return undefined
  const a = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {}
  const ids = door.apps(a)
  if (ids.length === 0 && door.unknownFromPage === true && storage.getStore()?.origin !== undefined && (settingIdsOf(installed).length > 0 || isolationInvalid(installed))) return refusal()
  const chain = anyIsolated() ? appsBehindCaller() : undefined
  // `app_call` by the app's own agent, in the name of its app: the call itself then refuses an app or a workflow that `requires.apps` does not name.
  const declares = chain !== undefined && tool === "app_call" ? appThatDeclares(chain) : undefined
  const granted = declares !== undefined && typeof a.callerAppId === "string" && sameApp(declares, a.callerAppId) && agentAppIn(installed, chain!.meta) === canonicalOf(installed, declares)
  for (const id of ids) {
    if (chain !== undefined && !granted && !isKnownIn(installed, id)) return appSessionRefused
    const r = isolatedAppRefusal(id, { ...(granted ? { granted } : {}), ...(door.always === true ? { always: true } : {}), ...(door.repair === true ? { repair: true } : {}) })
    if (r) return r
  }
  return undefined
}

/** The runs a caller may see: those of an app served on its own origin are left out for a caller that may not reach it. */
export function hideIsolatedRuns<T extends { appId?: string }>(runs: readonly T[]): T[] {
  return runs.filter(r => r.appId === undefined || isolatedAppRefusal(r.appId) === undefined)
}
