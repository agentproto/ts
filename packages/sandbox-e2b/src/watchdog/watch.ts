import { decide } from "./decide.js"
import { DEFAULT_MESSAGES, describeSteps, formatDuration, render } from "./messages.js"
import type { WatchStore } from "./store.js"
import {
  DEFAULT_WATCH_CONFIG,
  type BoxDriver,
  type Notice,
  type NoticeKind,
  type Notifier,
  type RecoveryReport,
  type WatchConfig,
  type WatchState,
} from "./types.js"

export interface WatchDeps {
  sandboxId: string
  driver: BoxDriver
  store: WatchStore
  notifier: Notifier
  cfg?: Partial<WatchConfig>
  messages?: Partial<Record<NoticeKind, string>>
  now?: () => number
  log?: (line: string) => void
}

let seq = 0

/** One tick: measure, decide, act, then deliver whatever is waiting in the outbox. Never throws. */
export async function watchTick(deps: WatchDeps): Promise<{ reason: string; status: WatchState["status"] }> {
  const cfg: WatchConfig = { ...DEFAULT_WATCH_CONFIG, ...deps.cfg }
  const now = deps.now ?? Date.now
  const log = deps.log ?? (() => {})
  const { sandboxId, driver, store } = deps
  const templates = { ...DEFAULT_MESSAGES, ...deps.messages }
  const t0 = now()
  const stamp = (ms: number): string => new Date(ms).toISOString().slice(11, 16) + "Z"
  const enqueue = (state: WatchState, kind: NoticeKind, vars: Record<string, string>): void => {
    const at = now()
    const message = render(templates[kind], { sandbox: sandboxId, time: stamp(at), detail: "", steps: "", downSince: "", downFor: "", cooldownUntil: "", ...vars })
    state.outbox.push({ id: `${at}-${++seq}`, kind, at, sandboxId, message, attempts: 0 })
  }
  let state = store.load(sandboxId)
  let reason = "error"
  try {
    const hold = store.holdActive(sandboxId, t0) !== undefined
    const probe = await driver.probe(sandboxId)
    const d = decide({ probe, state, hold, now: t0, cfg })
    state = d.state
    reason = d.reason
    store.save(sandboxId, state)
    const downSince = state.downSince ?? t0
    const detail = probe.detail ?? `state ${probe.state ?? "unknown"}, health ${probe.health === undefined ? "not measured" : probe.health ? "ok" : "failing"}`
    for (const a of d.actions) {
      if (a.type === "notice") {
        const lastRestart = state.lastRestartAt
        const cooling = lastRestart !== undefined && t0 - lastRestart < cfg.cooldownMs
        const cooldownUntil = lastRestart ? stamp(lastRestart + cfg.cooldownMs) : ""
        const action = a.kind === "down" ? (cooling ? `Not restarting yet: the last restart was less than the cooldown ago, next attempt not before ${cooldownUntil}.` : "Restarting it now.") : ""
        enqueue(state, a.kind, { downSince: stamp(downSince), detail, cooldownUntil, action })
      } else if (a.type === "restart") {
        // The "down" notice goes out BEFORE the restart, which can take minutes.
        state = await flushOutbox(state, deps.notifier, log)
        state.lastRestartAt = now()
        store.save(sandboxId, state)
        let report: RecoveryReport
        try {
          report = await driver.recover(sandboxId, probe.state)
        } catch (e) {
          report = { ok: false, steps: [{ name: "recover", ok: false, detail: e instanceof Error ? e.message : String(e) }] }
        }
        const check = report.ok ? await driver.verifyBack(sandboxId).catch(() => ({ health: false, history: false, detail: "verification failed" })) : undefined
        if (report.ok && check?.health && check.history) {
          enqueue(state, "back", { downFor: formatDuration(now() - downSince), steps: describeSteps(report) })
          state.status = "up"
          state.badStreak = 0
          delete state.wasMissing
          delete state.downSince
        } else {
          const extra = check ? [{ name: "verify", ok: false, detail: `health ${check.health ? "ok" : "failing"}, history ${check.history ? "present" : "missing"}${check.detail ? `, ${check.detail}` : ""}` }] : []
          enqueue(state, "restart-failed", { steps: describeSteps({ ok: false, steps: [...report.steps, ...extra] }), cooldownUntil: stamp((state.lastRestartAt ?? now()) + cfg.cooldownMs) })
        }
      } else if (a.type === "confirm-back") {
        const check = await driver.verifyBack(sandboxId).catch(() => ({ health: false, history: false }))
        if (check.health && check.history) {
          enqueue(state, "back", { downFor: formatDuration(now() - downSince), steps: "it recovered by itself or by hand" })
          state.status = "up"
          delete state.wasMissing
          delete state.downSince
        }
      }
    }
  } catch (e) {
    log(`[watch] tick failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  state = await flushOutbox(state, deps.notifier, log)
  try {
    store.save(sandboxId, state)
  } catch (e) {
    log(`[watch] could not save state: ${e instanceof Error ? e.message : String(e)}`)
  }
  return { reason, status: state.status }
}

/** Deliver in order; a failed one stays queued (retried next tick) and stops the line so order is kept. */
async function flushOutbox(state: WatchState, notifier: Notifier, log: (l: string) => void): Promise<WatchState> {
  const left: Notice[] = []
  let blocked = false
  for (const n of state.outbox) {
    if (blocked) {
      left.push(n)
      continue
    }
    try {
      await notifier.send(n)
    } catch (e) {
      n.attempts += 1
      log(`[watch] notice ${n.kind} not delivered (attempt ${n.attempts}): ${e instanceof Error ? e.message : String(e)}`)
      left.push(n)
      blocked = true
    }
  }
  return { ...state, outbox: left }
}

export interface WatchLoop {
  stop(): void
  done: Promise<void>
}

export function runWatch(deps: WatchDeps, opts: { signal?: AbortSignal } = {}): WatchLoop {
  const cfg = { ...DEFAULT_WATCH_CONFIG, ...deps.cfg }
  let stopped = opts.signal?.aborted ?? false
  let timer: ReturnType<typeof setTimeout> | undefined
  let wake: (() => void) | undefined
  const stop = (): void => {
    stopped = true
    if (timer) clearTimeout(timer)
    wake?.()
  }
  opts.signal?.addEventListener("abort", stop)
  const done = (async () => {
    while (!stopped) {
      await watchTick(deps)
      if (stopped) break // stop() fired during the tick: do not start a sleep nobody will cut
      await new Promise<void>(res => {
        wake = res
        timer = setTimeout(res, cfg.intervalMs)
      })
    }
  })().finally(() => opts.signal?.removeEventListener("abort", stop))
  return { stop, done }
}
