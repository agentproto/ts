/**
 * Daemon wiring of the memory guard (`memory-guard.ts`): installs the spawn
 * admission gate and starts the critical-stop watch, each only when its opt-in
 * is on (`AGENTPROTO_MEMORY_GUARD_ADMISSION`, `AGENTPROTO_MEMORY_GUARD_CRITICAL_STOP`).
 * Returns a disposer. With both off this does nothing at all.
 */
import { createSessionMessage, type SessionMessage } from "../messaging/session-message.js"
import type { SessionDescriptor } from "../sessions/types.js"
import type { SessionEndReason } from "../lifecycle/end-reason.js"
import { processTreeRss } from "./process-memory.js"
import {
  createCriticalWatch,
  createMemoryGuard,
  installMemoryGuard,
  resolveMemoryGuardConfig,
  type MemoryGuardConfig,
  type MeminfoReader,
  type StopCandidate,
} from "./memory-guard.js"

/** The slice of the sessions registry the guard needs. */
export interface MemoryGuardRegistry {
  list(): SessionDescriptor[]
  get(id: string): SessionDescriptor | undefined
  reapIdle(id: string, idleMs?: number, endedReason?: SessionEndReason, opts?: { allowWorking?: boolean }): boolean
  sendMessage(msg: SessionMessage, opts?: { source?: string; origin?: string }): Promise<unknown>
}

export function startMemoryGuard(opts: {
  registry: MemoryGuardRegistry
  config?: MemoryGuardConfig
  read?: MeminfoReader
  log?: (line: string) => void
}): () => void {
  const config = opts.config ?? resolveMemoryGuardConfig()
  const log = opts.log ?? ((line: string) => console.log(line))
  if (!config.admission && !config.criticalStop) return () => {}
  const { registry } = opts
  if (config.admission) installMemoryGuard(createMemoryGuard({ config, ...(opts.read ? { read: opts.read } : {}) }))
  log(
    `[memory-guard] armed: admission=${config.admission} criticalStop=${config.criticalStop} ` +
      `floor=${config.floorMb}MB critical=${config.criticalMb}MB`,
  )
  let watch: ReturnType<typeof createCriticalWatch> | undefined
  if (config.criticalStop) {
    watch = createCriticalWatch({
      config,
      ...(opts.read ? { read: opts.read } : {}),
      log,
      listLive: (): StopCandidate[] =>
        registry
          .list()
          .filter(s => s.kind === "agent-cli" && (s.status === "running" || s.status === "starting"))
          .map(s => ({
            id: s.id,
            ...(s.label ? { label: s.label } : {}),
            ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
            startedAt: s.startedAt,
            pid: s.pid ?? null,
            ...(s.keepAlive ? { keepAlive: true } : {}),
          })),
      rssByPid: pids => processTreeRss(pids),
      stop: id => registry.reapIdle(id, 0, "memory-guard-stopped", { allowWorking: true }),
      notifySupervisor: (parentId, text) => {
        const parent = registry.get(parentId)
        if (!parent || (parent.status !== "running" && parent.status !== "starting")) return
        void registry
          .sendMessage(
            createSessionMessage({ to: parentId, from: { relation: "system" }, text, kind: "blocker", urgency: "next-turn" }),
            { source: "memory-guard", origin: "memory-guard" },
          )
          .catch(() => {})
      },
    })
    watch.start()
  }
  return () => {
    watch?.stop()
    if (config.admission) installMemoryGuard(undefined)
  }
}
