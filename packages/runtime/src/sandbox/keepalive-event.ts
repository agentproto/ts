/** A `keepAlive` box the provider reports paused or stopped although the
 *  daemon expects it up (see `sandbox/keepalive.ts`). `resumed: false` carries
 *  the resume failure in `error`. */
export interface SandboxUnexpectedPauseEvent {
  type: "sandbox:unexpected-pause"
  sandboxId: string
  provider: string
  status: "running" | "paused" | "stopped" | "failed" | "gone"
  resumed: boolean
  error?: string
  /** The session that booted the box, when the ledger knows it. */
  originSessionId?: string
  ts: string
}
