/**
 * Keep-alive pass for sandbox boxes that are meant to stay up: a `keepAlive`
 * session's box, or one attached with `sandbox_attach` `keepAlive: true`.
 *
 * The daemon owns their lease, so it does not depend on an external scheduler
 * or on a turn being in flight (which is all the session proxy renews on):
 *  - a running box whose lease ends soon is renewed;
 *  - a box found paused or stopped although the ledger says it should be up is
 *    resumed, and `sandbox:unexpected-pause` is emitted;
 *  - except a paused box of a provider declaring `sleepsWhenIdle`: that is
 *    how it idles, and resuming it would only bill it.
 *
 * Renewal needs the provider's `probe()` to report `endsAt`; resuming only
 * needs `status`. No daemon is restarted and no box is ever stopped here. A
 * pause or stop the daemon did itself is recorded in the ledger first, which
 * takes the row out of this pass.
 */
import type { BootedSandbox, SandboxProvider, SandboxStatus } from "@agentproto/sandbox"
import type { SandboxUnexpectedPauseEvent } from "./keepalive-event.js"
import type { SandboxProviderCapabilities } from "./providers/types.js"
import { readSandboxLedger, recordSandboxLiveness, type SandboxLedgerEntry } from "./ledger.js"

export const DEFAULT_KEEPALIVE_INTERVAL_MS = 5 * 60_000
/** Renew once the lease has less than this left: two missed passes of slack. */
const RENEW_MARGIN_MS = 15 * 60_000
const LEASE_MS = 45 * 60_000
/** Bounds one provider call, so a hung one cannot stall every later pass. */
const CALL_TIMEOUT_MS = 2 * 60_000

export type SandboxKeepAliveAction = "ok" | "renewed" | "resumed" | "failed" | "gone" | "skipped"

export interface SandboxKeepAliveDeps {
  resolveProvider: (slug: string) => Promise<{
    provider: Pick<SandboxProvider, "probe" | "connect" | "connectForExec">
    capabilities?: Pick<SandboxProviderCapabilities, "sleepsWhenIdle">
  } | null>
  /** Whether an attached session still runs. A box whose attached sessions
   *  are all dead is left to expire, not renewed for ever. */
  isSessionLive: (sessionId: string) => boolean
  emit: (ev: SandboxUnexpectedPauseEvent) => void
  /** Boxes already reported as paused, so a failing resume reports once. */
  reported?: Set<string>
  readLedger?: () => SandboxLedgerEntry[]
  recordLiveness?: (sandboxId: string, alive: boolean) => void
  now?: () => number
}

const shouldBeUp = (row: SandboxLedgerEntry): boolean =>
  row.keepAlive === true && (row.state === "booted" || row.state === "connected")

async function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("sandbox provider call timed out")), CALL_TIMEOUT_MS)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function runSandboxKeepAlivePass(
  deps: SandboxKeepAliveDeps,
): Promise<Array<{ sandboxId: string; action: SandboxKeepAliveAction }>> {
  const readLedger = deps.readLedger ?? readSandboxLedger
  const reported = deps.reported ?? new Set<string>()
  const now = deps.now ?? Date.now
  const results: Array<{ sandboxId: string; action: SandboxKeepAliveAction }> = []

  for (const row of readLedger().filter(shouldBeUp)) {
    const { sandboxId } = row
    const done = (action: SandboxKeepAliveAction) => results.push({ sandboxId, action })
    const attached = row.attachedSessions ?? []
    if (attached.length > 0 && !attached.some(deps.isSessionLive)) {
      done("skipped")
      continue
    }
    let pausedAs: SandboxStatus | undefined
    try {
      const handle = await deps.resolveProvider(row.provider)
      const provider = handle?.provider
      if (!provider?.probe) {
        done("skipped")
        continue
      }
      const box = await bounded(provider.probe(sandboxId))
      if (!box.alive) {
        ;(deps.recordLiveness ?? recordSandboxLiveness)(sandboxId, false)
        done("gone")
        continue
      }
      const asleep = box.status === "paused" && handle?.capabilities?.sleepsWhenIdle === true
      if (!asleep && (box.status === "paused" || box.status === "stopped")) pausedAs = box.status
      else reported.delete(sandboxId)
      const expiring =
        box.status === "running" && box.endsAt !== undefined && Date.parse(box.endsAt) - now() < RENEW_MARGIN_MS
      if (!pausedAs && !expiring) {
        done("ok")
        continue
      }
      // The daemon may have paused or stopped it while we were probing.
      if (!readLedger().some(e => e.sandboxId === sandboxId && shouldBeUp(e))) {
        done("skipped")
        continue
      }
      const spec = { provider: row.provider, config: {} }
      const bootOpts = { env: {}, keepAlive: true, reattach: true }
      let opened: BootedSandbox
      // `connectForExec` takes no session slot and leaves the daemon alone.
      if (provider.connectForExec) opened = await bounded(provider.connectForExec(sandboxId, spec, bootOpts))
      else if (provider.connect) opened = await bounded(provider.connect(sandboxId, spec, bootOpts))
      else {
        done("skipped")
        continue
      }
      if (opened.extendTimeout) await bounded(opened.extendTimeout(LEASE_MS))
      // A resume stands on its own; a renewal is only the extension.
      else if (!pausedAs) throw new Error("lease ends soon and this box handle cannot extend it")
      if (pausedAs) {
        deps.emit(unexpectedPause(row, pausedAs, now(), true))
        reported.delete(sandboxId)
      }
      done(pausedAs ? "resumed" : "renewed")
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.warn(`[sandbox-keepalive] ${sandboxId}: ${message}`)
      if (pausedAs && !reported.has(sandboxId)) {
        reported.add(sandboxId)
        deps.emit(unexpectedPause(row, pausedAs, now(), false, message))
      }
      done("failed")
    }
  }
  return results
}

function unexpectedPause(
  row: SandboxLedgerEntry,
  status: SandboxStatus,
  at: number,
  resumed: boolean,
  error?: string,
): SandboxUnexpectedPauseEvent {
  return {
    type: "sandbox:unexpected-pause",
    sandboxId: row.sandboxId,
    provider: row.provider,
    status,
    resumed,
    ...(error !== undefined ? { error } : {}),
    ...(row.originSessionId ? { originSessionId: row.originSessionId } : {}),
    ts: new Date(at).toISOString(),
  }
}

/** Run the pass every `AGENTPROTO_SANDBOX_KEEPALIVE_INTERVAL_MS` (default 5
 *  minutes, non-positive disables). Passes never overlap. */
export function startSandboxKeepAliveTimer(opts: {
  resolveSandboxProvider: SandboxKeepAliveDeps["resolveProvider"]
  sessions: { get(id: string): { status: string } | undefined }
  events: { emit(ev: SandboxUnexpectedPauseEvent): void }
}): { stop(): void } {
  const raw = Number(process.env.AGENTPROTO_SANDBOX_KEEPALIVE_INTERVAL_MS ?? DEFAULT_KEEPALIVE_INTERVAL_MS)
  const intervalMs = Number.isFinite(raw) ? raw : DEFAULT_KEEPALIVE_INTERVAL_MS
  if (intervalMs <= 0) return { stop: () => {} }
  const reported = new Set<string>()
  let running = false
  const timer = setInterval(() => {
    if (running) return
    running = true
    void runSandboxKeepAlivePass({
      resolveProvider: opts.resolveSandboxProvider,
      isSessionLive: id => {
        const status = opts.sessions.get(id)?.status
        return status === "running" || status === "starting"
      },
      emit: ev => opts.events.emit(ev),
      reported,
    })
      .catch(err => console.warn(`[sandbox-keepalive] pass failed: ${err}`))
      .finally(() => {
        running = false
      })
  }, intervalMs)
  timer.unref?.()
  return { stop: () => clearInterval(timer) }
}
