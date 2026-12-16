import {
  ProvisionCancelledError,
  provisionScheduler,
  type ProvisionLease,
} from "./provision-scheduler.js"

export interface ProvisionLeaseKeeper {
  /** True while this keeper currently holds a scheduler slot. */
  readonly held: boolean
  acquire(): Promise<void>
  release(): void
  /** Release the slot while a command guard shim waits for admission. */
  onAdmissionWait(): Promise<void>
  /** Re-acquire a slot once the shim is admitted, before it runs the real tool. */
  onAdmissionAdmitted(): Promise<void>
}

export interface ProvisionLeaseRequest {
  repoKey: string
  callerKey?: string
  signal?: AbortSignal
  onQueued?: (position: number) => void
}

/**
 * Owns one provisioning-scheduler lease across a sequence of heavy phases and
 * can drop/re-take it around a command-guard admission wait. A guard refusal
 * can wait several minutes for host pressure or machine-wide slots; holding a
 * provisioning slot during that wait would block every other provisioning for
 * work that is not running yet.
 */
export function createProvisionLeaseKeeper(req: ProvisionLeaseRequest): ProvisionLeaseKeeper {
  let lease: ProvisionLease | undefined
  const release = (): void => {
    lease?.release()
    lease = undefined
  }
  const acquire = async (): Promise<void> => {
    if (lease) return
    if (req.signal?.aborted) throw new ProvisionCancelledError()
    lease = await provisionScheduler.acquire({
      repoKey: req.repoKey,
      ...(req.callerKey ? { callerKey: req.callerKey } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
      ...(req.onQueued ? { onQueued: req.onQueued } : {}),
    })
  }
  return {
    get held() {
      return lease !== undefined
    },
    acquire,
    release,
    onAdmissionWait: async () => {
      release()
    },
    onAdmissionAdmitted: async () => {
      await acquire()
    },
  }
}
