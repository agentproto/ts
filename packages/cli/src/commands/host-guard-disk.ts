/**
 * Disk-free guard for `agentproto host guard`: watches the volumes holding the
 * repository the guard runs in and the configured worktrees root, and alerts
 * once when free space crosses below a configurable threshold (default 20
 * GiB). A recovery above the threshold resets the crossing so a later drop
 * alerts again; staying below does not alert on every pass.
 */
import { statfs } from "node:fs/promises"
import { dirname } from "node:path"

export const DEFAULT_GUARD_DISK_FREE_GB = 20

export interface GuardDiskFree {
  path: string
  freeBytes: number
  totalBytes: number
  thresholdGb: number
  low: boolean
}

export interface DiskLowAlertMemory {
  low: boolean
  alertedAt?: string
  path?: string
  freeGb?: number
  thresholdGb?: number
}

export interface DiskLowDecision {
  alert: boolean
  memory: DiskLowAlertMemory
  memoryIfSent: DiskLowAlertMemory
}

/** Free space on the filesystem holding `path` (walking up to its nearest
 * existing ancestor). */
export async function probeDiskFree(path: string, thresholdGb: number): Promise<GuardDiskFree | null> {
  let probe = path
  for (;;) {
    try {
      const s = await statfs(probe)
      const freeBytes = s.bavail * s.bsize
      return {
        path,
        freeBytes,
        totalBytes: s.blocks * s.bsize,
        thresholdGb,
        low: freeBytes < thresholdGb * 1024 ** 3,
      }
    } catch {
      const parent = dirname(probe)
      if (parent === probe) return null
      probe = parent
    }
  }
}

/** Lowest free-space reading across the paths' volumes, or null when none
 * could be probed. */
export async function probeLowestDiskFree(
  paths: readonly string[],
  thresholdGb: number,
): Promise<GuardDiskFree | null> {
  let lowest: GuardDiskFree | null = null
  for (const path of paths) {
    const reading = await probeDiskFree(path, thresholdGb)
    if (!reading) continue
    if (lowest === null || reading.freeBytes < lowest.freeBytes) lowest = reading
  }
  return lowest
}

/**
 * Decide whether a low-disk alert should be sent. Pure.
 * - no reading: nothing changes (unknown never alerts or resets);
 * - above/equal threshold: memory resets to not-low, no alert;
 * - below threshold and previous memory was not low: alert (a downward
 *   crossing), memoryIfSent records the alerted episode;
 * - below threshold and previous memory was already low: no alert, memory
 *   stays as it was (so a missed/failed send retries on the next pass).
 */
export function decideDiskLowAlert(input: {
  reading: GuardDiskFree | null
  previous: DiskLowAlertMemory | undefined
  thresholdGb: number
  nowMs: number
}): DiskLowDecision {
  const previous = input.previous ?? { low: false }
  const reading = input.reading
  if (!reading) return { alert: false, memory: previous, memoryIfSent: previous }
  const low = reading.freeBytes < input.thresholdGb * 1024 ** 3
  if (!low) {
    const reset: DiskLowAlertMemory = { low: false }
    return { alert: false, memory: reset, memoryIfSent: reset }
  }
  if (previous.low === true) return { alert: false, memory: previous, memoryIfSent: previous }
  return {
    alert: true,
    memory: previous,
    memoryIfSent: {
      low: true,
      alertedAt: new Date(input.nowMs).toISOString(),
      path: reading.path,
      freeGb: reading.freeBytes / 1024 ** 3,
      thresholdGb: input.thresholdGb,
    },
  }
}
