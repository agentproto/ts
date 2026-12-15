import { DEFAULT_REATTACH_TIMEOUT_MS } from "../sandbox/reattach.js"

/** Concurrency cap for the boot-time passes (eager resume, continue-on-boot)
 *  so a box-wide restart doesn't spawn every adapter at once (§5
 *  "Resume-storm control"). Default 4; override via
 *  AGENTPROTO_RESUME_CONCURRENCY, mirroring AGENTPROTO_POLICY_CONCURRENCY. */
export function bootResumeConcurrency(): number {
  const raw = process.env.AGENTPROTO_RESUME_CONCURRENCY
  const parsed = raw ? Number.parseInt(raw, 10) : NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 4
}

/** Per-row deadline for the boot sandbox reattach pass (connect + daemon
 *  connect + probe) — see `runSandboxReattachPass`'s `timeoutMs`. Default
 *  {@link DEFAULT_REATTACH_TIMEOUT_MS}; override via
 *  AGENTPROTO_REATTACH_TIMEOUT_MS, mirroring AGENTPROTO_RESUME_CONCURRENCY. */
export function bootSandboxReattachTimeoutMs(): number {
  const raw = process.env.AGENTPROTO_REATTACH_TIMEOUT_MS
  const parsed = raw ? Number.parseInt(raw, 10) : NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_REATTACH_TIMEOUT_MS
}
