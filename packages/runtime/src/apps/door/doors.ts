/**
 * The accesses of one gateway. Every start of an agent goes through its adapter resolver (a launch, a restart, a resume, the step of a
 * workflow), so that is where an app's session gets its access: a new one each time, never the port of an earlier start.
 *
 * With `apps.door` on, the session of an app starts closed or does not start: a machine, a harness or a setting that would leave the
 * daemon's usual port open to it is a refusal that says why.
 */

import { resolveCommandSandbox } from "@agentproto/command-sandbox"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import { revokeSessionTokens } from "../../sessions/credentials.js"
import { SESSION_ID_ENV } from "../../sessions/env.js"
import { appSessionOf } from "../session-refusals/lookup.js"
import { openAccess, type Access, type DoorDaemon } from "./access.js"
import { APP_SESSION_TOOLS } from "./allowed.js"
import { createLiveness, type Liveness } from "./liveness.js"
import { closedStart, localServices, planMounts, type MountLists, type StartOptions } from "./launch.js"
import { NO_TOOL, toolListsAdmit } from "../../tools/tool-subset.js"

export const APP_DOOR_REFUSED = "app_door_unavailable"

type Factory = (denyTools?: ReadonlySet<string>, callerSessionId?: string, origin?: string, deferred?: boolean, allowTools?: ReadonlySet<string>, surface?: string, credentialSessionId?: string, profile?: readonly string[], requestBaseUrl?: string, appCallToken?: string, bareClaim?: boolean, entry?: "mcp" | "rest") => ReturnType<DoorDaemon["buildServer"]>

export interface AppDoors {
  /** The gateway's options with its adapter resolver wrapped (none given: the options as they are). */
  options<T extends { resolveAgentAdapter?: AgentAdapterResolver | undefined }>(opts: T): T
  /** Said once, when the daemon has read its configuration. */
  configure(on: boolean, daemonMcpUrl: string): void
  /** Whether the setting is on. */
  isOn(): boolean
  /** The HTTP server is up: an access can now serve. */
  attach(daemon: { factory: Factory; serve: DoorDaemon["serve"] }): void
  /** The HTTP server stops: every access closes, and none opens. */
  detach(): Promise<void>
}

export function createAppDoors(seam: { closesThisMachine?: () => boolean; log?: (line: string) => void; watchMs?: number } = {}): AppDoors {
  const closes = seam.closesThisMachine ?? (() => resolveCommandSandbox()?.closesThisMachine === true)
  const log = seam.log ?? ((line: string) => console.warn(line))
  const open = new Map<string, Access>()
  let config: { on: boolean; daemonMcpUrl: string } | undefined
  let daemon: { factory: Factory; serve: DoorDaemon["serve"] } | undefined

  const drop = async (sessionId: string, access: Access): Promise<void> => {
    if (open.get(sessionId) === access) open.delete(sessionId)
    await access.close()
  }

  const openFor = async (sessionId: string, appId: string, lists: MountLists, program: Liveness): Promise<Access> => {
    if (daemon === undefined) throw refused(appId, "the daemon is not serving yet, or is stopping")
    const serving = daemon
    const { factory, serve } = serving
    const admitted = [...APP_SESSION_TOOLS].filter(tool => toolListsAdmit(tool, lists))
    const access = await openAccess({
      sessionId,
      appId,
      log,
      appOfSession: id => (program.gone() ? undefined : appSessionOf(id)?.boundary.appId),
      daemon: {
        serve,
        // No credential session: the call is the app's, never one a session's own proof could widen. Never deferred: the list is short.
        buildServer: id => factory(undefined, id, undefined, false, new Set(admitted.length > 0 ? admitted : [NO_TOOL]), undefined, undefined, undefined, undefined, undefined, undefined, "mcp"),
      },
    })
    // The daemon may have stopped while the port was opening: its accesses are closed already, and this one would be left behind.
    if (daemon !== serving) {
      await access.close()
      throw refused(appId, "the daemon is stopping")
    }
    const before = open.get(sessionId)
    open.set(sessionId, access)
    await before?.close()
    return access
  }

  const wrap = (resolve: AgentAdapterResolver): AgentAdapterResolver => async slug => {
    const adapter = await resolve(slug)
    if (adapter === null) return adapter
    return {
      ...adapter,
      async startSession(opts: StartOptions) {
        const sessionId = opts.env?.[SESSION_ID_ENV]
        if (config === undefined || !config.on) return adapter.startSession(opts)
        const appId = appSessionOf(sessionId)?.boundary.appId
        if (sessionId === undefined || appId === undefined) {
          // Zones are only ever those of an app: closed files with nobody to answer for is a start this wrapper cannot judge.
          if (opts.fsZones !== undefined) throw refused("unknown", "the app this session belongs to is not known")
          return adapter.startSession(opts)
        }
        if (!closes()) throw refused(appId, `this machine (${process.platform}) cannot close its own addresses to a program`)
        if (opts.fsZones === undefined) throw refused(appId, `the harness '${slug}' cannot be confined`)
        if (adapter.closesLocalPorts !== true) throw refused(appId, `the harness '${slug}' does not run with this machine's own addresses closed`)
        const services = localServices(opts)
        if (services.length > 0) throw refused(appId, `it depends on a program of this machine, set by ${services.join(", ")}`)
        const plan = planMounts(opts.mcpServers, config.daemonMcpUrl)
        if (plan.dropped.length > 0) log(`[app-door] ${sessionId}: not mounted, served on this machine: ${plan.dropped.join(", ")}`)
        const program = createLiveness(seam.watchMs)
        const access = plan.daemon ? await openFor(sessionId, appId, plan.daemon.lists, program) : undefined
        revokeSessionTokens(sessionId)
        try {
          const session = await adapter.startSession(closedStart(opts, plan, access))
          if (access === undefined) return session
          const close = session.close.bind(session)
          // The program may also die with nobody told: it is looked at, so the access does not outlive it.
          program.watch(session, () => void drop(sessionId, access))
          return Object.assign(session, {
            close: async () => {
              program.stop()
              try { await close() } finally { await drop(sessionId, access) }
            },
          })
        } catch (err) {
          if (access) await drop(sessionId, access)
          throw err
        }
      },
    }
  }

  return {
    options: opts => (opts.resolveAgentAdapter ? { ...opts, resolveAgentAdapter: wrap(opts.resolveAgentAdapter) } : opts),
    configure: (on, daemonMcpUrl) => { config = { on, daemonMcpUrl } },
    isOn: () => config?.on === true,
    attach: given => { daemon = given },
    async detach() {
      daemon = undefined
      const all = [...open.values()]
      open.clear()
      await Promise.all(all.map(a => a.close()))
    },
  }
}

const refused = (appId: string, why: string): Error => new Error(`${APP_DOOR_REFUSED}: the session of app '${appId}' was not started: ${why} (\`apps.door\` is on)`)
