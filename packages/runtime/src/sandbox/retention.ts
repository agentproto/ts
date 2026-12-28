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
): Promise<"running" | "paused" | "gone" | "unknown"> {
  try {
    const box = await probe?.()
    if (box?.alive === false) return "gone"
    if (box?.state === "paused" || box?.state === "suspended") return "paused"
    if (box?.state === "running") return "running"
  } catch {
    // Transport failures do not establish that it is safe to destroy a box.
  }
  return "unknown"
}

export async function releaseSandboxAfterFailure(
  host: { sandboxId: string; pause?(): Promise<void>; stop(): Promise<void> },
  pauseOnReuse = false,
): Promise<void> {
  const retained = isSandboxRetained(host.sandboxId)
  if (retained) {
    if (!host.pause) {
      console.warn(`[sandbox] retained sandbox "${host.sandboxId}" has no pause(); stopping it explicitly instead of leaving it running`)
      await host.stop().catch(() => undefined)
      recordSandboxState(host.sandboxId, "stopped")
      return
    }
    try {
      await host.pause()
      recordSandboxState(host.sandboxId, "paused")
    } catch (err) {
      console.warn(`[sandbox] could not pause retained sandbox "${host.sandboxId}": ${err}`)
    }
  } else if (pauseOnReuse && host.pause) {
    await host.pause().catch(() => undefined)
    recordSandboxState(host.sandboxId, "paused")
  } else {
    await host.stop().catch(() => undefined)
    recordSandboxState(host.sandboxId, "stopped")
  }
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
    if (state === "paused" || state === "unknown") return "alive"
    if (state === "gone") return "dead"
  }
  return daemonProbe().catch((): "inconclusive" => "inconclusive")
}
