import { decide } from "./decide.js"
import { assessLoss } from "./loss.js"
import { DEFAULT_MESSAGES, describeSteps, formatDuration, render, type MessageKey, type Messages } from "./messages.js"
import type { WatchStore } from "./store.js"
import {
  DEFAULT_WATCH_CONFIG,
  type BackCheck,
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
  messages?: Partial<Record<MessageKey, string>>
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
  const templates: Messages = { ...DEFAULT_MESSAGES, ...deps.messages }
  const t0 = now()
  const stamp = (ms: number): string => new Date(ms).toISOString().slice(11, 16) + "Z"
  /** With the date: a lost period can straddle midnight, so its ends must be unambiguous. */
  const stampDated = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z"
  const enqueue = (state: WatchState, kind: NoticeKind, vars: Record<string, string>): void => {
    const at = now()
    const message = render(templates[kind], { sandbox: sandboxId, time: stamp(at), detail: "", steps: "", downSince: "", downFor: "", cooldownUntil: "", lostFrom: "", lostTo: "", ...vars })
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
    const health = probe.health === undefined ? templates["health-unmeasured"] : probe.health ? templates["health-ok"] : templates["health-failing"]
    const detail =
      probe.reason === "paused"
        ? templates["detail-paused"]
        : probe.reason === "health-failing"
          ? templates["detail-health-failing"]
          : probe.reason === "no-answer"
            ? render(templates["detail-no-answer"], { error: probe.detail ?? "" })
            : (probe.detail ?? render(templates["detail-state"], { state: probe.state ?? "unknown", health }))
    for (const a of d.actions) {
      if (a.type === "notice") {
        const lastRestart = state.lastRestartAt
        const cooling = lastRestart !== undefined && t0 - lastRestart < cfg.cooldownMs
        const cooldownUntil = lastRestart ? stamp(lastRestart + cfg.cooldownMs) : ""
        const action = a.kind === "down" ? (cooling ? render(templates["action-cooldown"], { cooldownUntil }) : templates["action-restart"]) : ""
        enqueue(state, a.kind, { downSince: stamp(downSince), downFor: formatDuration(t0 - downSince, templates), detail, cooldownUntil, action })
      } else if (a.type === "restart") {
        // The "down" notice goes out BEFORE the restart, which can take minutes.
        state = await flushOutbox(state, deps.notifier, log)
        // Stamped before the attempt so that a crash mid-restart never makes a second restart follow at once.
        const previousRestartAt = state.lastRestartAt
        state.lastRestartAt = now()
        store.save(sandboxId, state)
        let report: RecoveryReport
        try {
          report = await driver.recover(sandboxId, probe.state)
        } catch (e) {
          report = { ok: false, steps: [{ name: "recover", ok: false, detail: e instanceof Error ? e.message : String(e) }] }
        }
        // A restart that never paused nor resumed anything (the provider refused the pause every time) changed nothing:
        // it must not use up the cooldown, or a frozen box would stay down for the whole window. Retry sooner, with a
        // delay that doubles, never longer than the cooldown.
        // Drivers set `touched`; a driver that does not (or a recover that threw) is read from the steps.
        const touched = report.touched ?? report.steps.some(s => s.ok && (s.name === "pause" || s.name === "cold resume"))
        let retryAt: number | undefined
        if (!touched) {
          if (previousRestartAt === undefined) delete state.lastRestartAt
          else state.lastRestartAt = previousRestartAt
          const failures = (state.untouchedFailures ?? 0) + 1
          state.untouchedFailures = failures
          retryAt = now() + Math.min(cfg.cooldownMs, cfg.intervalMs * 2 ** (failures - 1))
          state.retryNotBefore = retryAt
        } else {
          delete state.retryNotBefore
          delete state.untouchedFailures
        }
        const check = report.ok ? await driver.verifyBack(sandboxId).catch((): BackCheck => ({ health: false, history: false, detail: templates["verify-failed"] })) : undefined
        if (report.ok && check?.health && check.history) {
          const loss = assessLoss({
            pausedByUs: report.pausedByUs === true,
            ...(check.lastWriteAt !== undefined ? { restoredWriteAt: check.lastWriteAt } : {}),
            ...(state.lastWriteAt !== undefined ? { knownWriteAt: state.lastWriteAt } : {}),
            since: state.lastGoodAt ?? downSince,
          })
          const vars = { downFor: formatDuration(now() - downSince, templates), steps: describeSteps(report, templates) }
          if (loss.kind === "lost") enqueue(state, "back-lost", { ...vars, lostFrom: stampDated(loss.from), lostTo: stampDated(loss.to) })
          else if (loss.kind === "unsure") enqueue(state, "back-unsure", { ...vars, lostFrom: stampDated(loss.since) })
          else enqueue(state, "back", vars)
          state.status = "up"
          state.badStreak = 0
          state.lastGoodAt = now()
          if (check.lastWriteAt !== undefined) state.lastWriteAt = check.lastWriteAt
          delete state.wasMissing
          delete state.downSince
          delete state.stillDownNotified
          delete state.downDeclaredAt
          delete state.retryNotBefore
          delete state.untouchedFailures
        } else {
          const extra = check
            ? [
                {
                  name: "verify",
                  ok: false,
                  detail: render(templates["verify-detail"], {
                    health: check.health ? templates["health-ok"] : templates["health-failing"],
                    history: check.history ? templates["history-present"] : templates["history-missing"],
                    extra: check.historyFailing ? `, ${templates["history-failing"]}` : check.detail ? `, ${check.detail}` : "",
                  }),
                },
              ]
            : []
          enqueue(state, "restart-failed", { steps: describeSteps({ ok: false, steps: [...report.steps, ...extra] }, templates), cooldownUntil: stamp(retryAt ?? (state.lastRestartAt ?? now()) + cfg.cooldownMs) })
        }
      } else if (a.type === "confirm-back") {
        const check = await driver.verifyBack(sandboxId).catch((): BackCheck => ({ health: false, history: false }))
        if (check.health && check.history) {
          // Nobody paused the box on purpose here (it came back by itself, or was restored by hand from a snapshot):
          // A stamp older than the newest write seen while healthy is a loss; a box that reappeared after being missing
          // (restored from a snapshot) without a stamp is only "possibly older"; one that never stopped being reachable
          // by the provider kept its own disk.
          const loss = assessLoss({
            pausedByUs: false,
            ...(check.lastWriteAt !== undefined ? { restoredWriteAt: check.lastWriteAt } : {}),
            ...(state.lastWriteAt !== undefined ? { knownWriteAt: state.lastWriteAt } : {}),
            since: state.lastGoodAt ?? downSince,
          })
          const vars = { downFor: formatDuration(now() - downSince, templates), steps: templates["recovered-alone"] }
          if (loss.kind === "lost") enqueue(state, "back-lost", { ...vars, lostFrom: stampDated(loss.from), lostTo: stampDated(loss.to) })
          else if (loss.kind === "unsure" && state.wasMissing) enqueue(state, "back-unsure", { ...vars, lostFrom: stampDated(loss.since) })
          else enqueue(state, "back", vars)
          state.status = "up"
          if (check.lastWriteAt !== undefined) state.lastWriteAt = check.lastWriteAt
          delete state.wasMissing
          delete state.downSince
          delete state.stillDownNotified
          delete state.downDeclaredAt
          delete state.retryNotBefore
          delete state.untouchedFailures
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
