import { lstatSync, mkdirSync, rmSync } from "node:fs"
import type { SandboxProbeResult } from "@agentproto/sandbox"
import { recordSandboxState, sandboxLedgerPath } from "./ledger.js"

// Keep this monotonic marker outside the mutable ledger. A failed ledger
// write, a reconnect, or a stale writer must never erase the protection.
function markerPath(sandboxId: string, ledgerPath = sandboxLedgerPath()): string {
  return `${ledgerPath}.retained/box-${encodeURIComponent(sandboxId)}`
}

export function retainSandbox(sandboxId: string, ledgerPath?: string): void {
  mkdirSync(markerPath(sandboxId, ledgerPath), { recursive: true, mode: 0o700 })
}

export function releaseSandboxRetention(sandboxId: string, ledgerPath?: string): void {
  rmSync(markerPath(sandboxId, ledgerPath), { recursive: true, force: true })
}

export function isSandboxRetained(sandboxId: string, ledgerPath?: string): boolean {
  try {
    lstatSync(markerPath(sandboxId, ledgerPath))
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT"
  }
}

export async function observeSandboxState(
  probe?: () => Promise<SandboxProbeResult>,
): Promise<"running" | "paused" | "gone" | "unavailable" | "unknown"> {
  if (!probe) return "unavailable"
  try {
    const box = await probe()
    if (box?.alive === false) return "gone"
    const state = box?.state?.toLowerCase()
    if (state === "paused" || state === "suspended" || state === "stopped") return "paused"
    if (state === "running" || state === "starting") return "running"
    if (state === "crashed" || state === "missing") return "gone"
    return "unknown"
  } catch {
    // Transport failures do not establish that it is safe to destroy a box.
    return "unavailable"
  }
}

/** False when the teardown failed: the box may still run, and the ledger keeps
 *  saying so. */
export async function releaseSandboxAfterFailure(
  host: { sandboxId: string; pause?(): Promise<void>; stop(opts?: { force?: boolean }): Promise<void> },
  pauseOnReuse = false,
): Promise<boolean> {
  const retained = isSandboxRetained(host.sandboxId)
  if (retained) {
    if (!host.pause) {
      console.warn(`[sandbox] retained sandbox "${host.sandboxId}" has no pause(); stopping it explicitly instead of leaving it running`)
      try {
        await host.stop({ force: true })
        recordSandboxState(host.sandboxId, "stopped")
        releaseSandboxRetention(host.sandboxId)
        return true
      } catch (err) {
        console.warn(`[sandbox] could not stop retained sandbox "${host.sandboxId}"; keeping its marker: ${err}`)
        return false
      }
    }
    try {
      await host.pause()
      recordSandboxState(host.sandboxId, "paused")
    } catch (err) {
      console.warn(`[sandbox] could not pause retained sandbox "${host.sandboxId}": ${err}`)
      return false
    }
    return true
  }
  const pause = pauseOnReuse && host.pause !== undefined
  try {
    await (pause ? host.pause!() : host.stop())
  } catch (err) {
    console.warn(`[sandbox] could not ${pause ? "pause" : "stop"} sandbox "${host.sandboxId}": ${err}`)
    return false
  }
  recordSandboxState(host.sandboxId, pause ? "paused" : "stopped")
  return true
}

/**
 * Decide one watchdog probe without waking a sleeping box: ask the provider
 * control plane first. A paused box (or a provider that cannot answer) counts
 * as alive and gets NO daemon traffic; a gone box is dead; only a running box
 * is probed over its daemon URL.
 */
export async function watchdogLiveness(
  providerProbe: (() => Promise<SandboxProbeResult>) | undefined,
  daemonProbe: () => Promise<"alive" | "dead" | "unresponsive" | "inconclusive">,
): Promise<"alive" | "dead" | "unresponsive" | "inconclusive"> {
  if (providerProbe) {
    const state = await observeSandboxState(providerProbe)
    // Paused/suspended/stopped: alive, and NO daemon traffic that could wake
    // a traffic-triggered-resume box. crashed/missing: definitively dead.
    if (state === "paused" || state === "unavailable") return "alive"
    if (state === "gone") return "dead"
    // `unavailable` (control-plane outage) deliberately counts as alive and
    // skips daemon traffic: we never authorize destruction on an unknown
    // provider state. `unknown` (unrecognized provider state) DOES probe the
    // daemon so a crashed box is not masked, but close() still refuses to
    // destroy it because the provider never confirmed `running`.
  }
  return daemonProbe().catch((): "inconclusive" => "inconclusive")
}
