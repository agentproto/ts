/** The gate as the daemon builds it: the real configuration, seal, journal and sessions registry. */

import { statSync } from "node:fs"
import { join } from "node:path"

import { CONFIG_FILE_PATH } from "../../config/config.js"
import { recognisedOperatorOf } from "../../sessions/attested-identity.js"
import { createNoticeStore } from "../notices.js"
import { defaultApprovalsHomeDir } from "../store.js"
import { agentChainOf, type IdentityRowWithParent } from "../rules/explain.js"
import { RULES_SEAL_FILE } from "../rules/seal.js"
import { readRulesNow } from "./rules-read.js"
import { createCallGate, type CallGate, type CallGateDeps, type LoadedRules } from "./gate.js"
import type { SessionEventBus } from "../../sessions/event-bus.js"
import { recoverRulesApply } from "../rules-change/apply.js"
import { installCallGate } from "./installed.js"
import { installedLaunchGuard, installLaunchGuard, type LaunchGuard } from "../../mcp/client-pool.js"
import { createLaunchGuard } from "../../mcp/launch-guard.js"
import { DAEMON_PID_ENV } from "../../operator-proof/client.js"
import { daemonMountNamesOf, installDaemonMounts, type MountEntry } from "./daemon-served.js"
import { forgetRuledPermission } from "./ruled-permissions.js"
import { createHarnessRequests, type HarnessRequestsEngine } from "../harness-requests/requests.js"
import { installHarnessRequests } from "../harness-requests/installed.js"
import { watchResolutions } from "../harness-requests/wire.js"
import { installNativeLines, type NativeLinesReader } from "../native-lines/installed.js"
import { createRefusalReminder, installRefusalReminder, watchForReminders, type ReminderRegistry } from "../refusal-reminder/index.js"

export interface DaemonCallGateOptions {
  registry: { get(id: string): (IdentityRowWithParent & { mcpServers?: readonly MountEntry[] }) | undefined; /** With it, the start says in one line how many sessions carry an operator that was not proved. */ list?(): readonly IdentityRowWithParent[] }
  findApprovalForCall: CallGateDeps["findApprovalForCall"]
  consume?: CallGateDeps["consume"]
  findRefusal?: CallGateDeps["findRefusal"]
  engine?: CallGateDeps["engine"]
  stateDir?: string
  /** Set by a gateway that keeps nothing: an unrecorded start is refused outright, never left waiting on a card. */
  ephemeral?: boolean
  /** The configuration file; defaults to the daemon's own. */
  configPath?: string
  log?: (line: string) => void
  /** The session events: a permission settled by any route leaves the table of the prompts a rule is looking at. */
  events?: Pick<SessionEventBus, "on">
  /** The daemon's own `/mcp` URL: with it, a harness tool served through a mount of the daemon is recognised (`daemon-served.ts`). */
  daemonMcpUrl?: string
  /** The sessions registry, to give an agent the reason of a refusal that ended its turn (`refusal-reminder/`). Without it, nothing is reminded. */
  reminders?: ReminderRegistry
}

export { readConfigStrict } from "./rules-read.js"

const stamp = (path: string): string => {
  try {
    const s = statSync(path)
    return `${s.mtimeMs}:${s.size}`
  } catch {
    return "-"
  }
}

/** The rules and the chain of identities as the daemon reads them: shared by the gate and by what computes a session's native lines. */
export function daemonRulesReader(opts: DaemonCallGateOptions): NativeLinesReader {
  // Every gated call reads the rules: the answer is kept while none of the three files it comes from changed.
  let cached: { key: string; value: LoadedRules } | undefined
  const stateDir = (): string => opts.stateDir ?? defaultApprovalsHomeDir()
  const log = opts.log ?? ((line: string) => console.warn(line))
  return {
    loadRules: async (): Promise<LoadedRules | "unreadable"> => {
      const path = opts.configPath ?? CONFIG_FILE_PATH()
      const dir = stateDir()
      // A rules write a stop left half done is finished before anything is read: the copy in the configuration must say what the seal says.
      await recoverRulesApply({ stateDir: dir, configPath: path, report: log }).catch(err => log(`[call-gate] a rules write could not be finished: ${err instanceof Error ? err.message : String(err)}`))
      const key = [path, stamp(path), dir, stamp(join(dir, RULES_SEAL_FILE)), stamp(join(dir, "audit", "audit-log.jsonl"))].join("|")
      if (cached?.key === key) return cached.value
      const value = await readRulesNow(path, dir)
      if (value === "unreadable") return value
      cached = { key, value }
      return value
    },
    // A launch that has no descriptor yet gives its identity: it stands for the row the descriptor will be written with.
    chainOf: (id, launch) =>
      agentChainOf(id, key => (launch !== undefined && key === id ? { kind: "agent-cli", ...launch } : opts.registry.get(key))),
    knows: id => opts.registry.get(id) !== undefined,
  }
}

export function createDaemonCallGate(opts: DaemonCallGateOptions): CallGate {
  const log = opts.log ?? ((line: string) => console.warn(line))
  // The rules never let a session whose operator was named without proof through (`allow`), and it answers as nobody's delegate. One line, the count only: `permissions_explain` has each session.
  const unproved = (opts.registry.list?.() ?? []).filter(r => r.kind !== "external" && r.operator !== undefined && r.operatorProved !== true).length
  if (unproved > 0) log(`[call-gate] ${unproved} session(s) carry an operator that was not proved at launch: the rules written for that operator hold them back but never let them through, and they answer as nobody's delegate. permissions_explain shows each one.`)
  const reader = daemonRulesReader(opts)
  return createCallGate({
    loadRules: reader.loadRules,
    chainOf: reader.chainOf,
    attestedOperatorOf: id => recognisedOperatorOf(id, opts.registry.get(id)),
    findApprovalForCall: opts.findApprovalForCall,
    ...(opts.findRefusal ? { findRefusal: opts.findRefusal } : {}),
    ...(opts.consume ? { consume: opts.consume } : {}),
    ...(opts.engine ? { engine: opts.engine } : {}),
    writeNotice: notice => createNoticeStore(opts.stateDir ?? defaultApprovalsHomeDir()).record(notice),
    onReport: report => log(`[call-gate] ${report.code}: ${report.message}`),
  })
}

/** What the marker held before the first gateway of this process set it. */
let markerBefore: string | undefined

/** `dispose` removes this gateway's launch guard, and the marker once no gateway of the process has one. */
function installStartGuard(guard: LaunchGuard): () => void {
  if (installedLaunchGuard() === undefined) markerBefore = process.env[DAEMON_PID_ENV]
  const remove = installLaunchGuard(guard)
  const marker = String(process.pid)
  process.env[DAEMON_PID_ENV] = marker
  return () => {
    remove()
    if (installedLaunchGuard() !== undefined || process.env[DAEMON_PID_ENV] !== marker) return
    if (markerBefore === undefined) delete process.env[DAEMON_PID_ENV]
    else process.env[DAEMON_PID_ENV] = markerBefore
  }
}

/** The daemon's gate, built and installed for every site to read (`installedCallGate`). */
export function installDaemonCallGate(opts: DaemonCallGateOptions): CallGate & { dispose(): void } {
  const gate = createDaemonCallGate(opts)
  installCallGate(gate)
  // What computes the native lines of a session reads the same rules and chains.
  installNativeLines(daemonRulesReader(opts))
  // The server the daemon mounted for a session, read from the descriptor its launch, resume or restart wrote. Without the daemon's own URL nothing is recognised.
  const daemonMcpUrl = opts.daemonMcpUrl
  // What the daemon starts on its own is asked through this gate, and what it starts is marked as not the operator's tool.
  const dispose = installStartGuard(createLaunchGuard({ gate, ...(opts.ephemeral === true ? { ephemeral: true } : {}), ...(opts.stateDir !== undefined ? { stateDir: opts.stateDir } : {}), ...(daemonMcpUrl !== undefined ? { daemonMcpUrl } : {}), ...(opts.log ? { log: opts.log } : {}) }))
  installDaemonMounts(daemonMcpUrl === undefined ? undefined : sessionId => daemonMountNamesOf(opts.registry.get(sessionId)?.mcpServers, daemonMcpUrl, sessionId))
  // A held `ask` opens its request when the engine can take it (a minimal engine, as in a test, keeps the wait it had).
  const requests = opts.engine !== undefined && isRequestsEngine(opts.engine) ? createHarnessRequests({ engine: opts.engine, log: opts.log ?? (line => console.warn(line)) }) : undefined
  installHarnessRequests(requests)
  void requests?.sweepLeftovers().catch(err => (opts.log ?? console.warn)(`[harness-request] leftovers could not be closed: ${err instanceof Error ? err.message : String(err)}`))
  opts.events?.on("session:permission-resolved", ev => forgetRuledPermission(ev.permissionId))
  if (opts.events && requests) watchResolutions(opts.events, requests)
  const reminder = opts.reminders !== undefined && opts.events !== undefined ? createRefusalReminder({ registry: opts.reminders, log: opts.log ?? (line => console.warn(line)) }) : undefined
  installRefusalReminder(reminder)
  if (reminder !== undefined && opts.events !== undefined) watchForReminders(opts.events, reminder)
  return Object.assign(gate, { dispose })
}

const isRequestsEngine = (e: object): e is HarnessRequestsEngine => ["get", "list", "cancel", "recordApplied", "request", "wait", "consume"].every(k => typeof (e as Record<string, unknown>)[k] === "function")
