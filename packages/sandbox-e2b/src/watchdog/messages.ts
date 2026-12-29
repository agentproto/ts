import type { NoticeKind, RecoveryReport } from "./types.js"

/** Default texts (English). A deployment can override any of them with `--messages-file <path>`;
 *  placeholders: {sandbox} {time} {downSince} {downFor} {steps} {cooldownUntil} {detail}. */
export const DEFAULT_MESSAGES: Record<NoticeKind, string> = {
  down: "Sandbox {sandbox} stopped answering at {downSince} ({detail}). Restarting it now.",
  back: "Sandbox {sandbox} is back at {time} after {downFor}. Health is OK and its history is present. Done: {steps}.",
  "restart-failed": "Restart of sandbox {sandbox} FAILED at {time}. Tried: {steps}. It is still down; the next attempt is not before {cooldownUntil}.",
  "restart-skipped": "Sandbox {sandbox} is down but was restarted less than the cooldown ago; next attempt not before {cooldownUntil}.",
  missing: "Sandbox {sandbox} no longer exists at the provider (not paused, not running). Nothing to restart: restore it from a snapshot.",
}

export function render(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k]! : m))
}

export function describeSteps(r: RecoveryReport): string {
  return r.steps.map(s => `${s.name} ${s.ok ? "ok" : "failed"}${s.detail ? ` (${s.detail})` : ""}`).join(", ") || "nothing"
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 90) return `${s} s`
  const m = Math.round(s / 60)
  return m < 90 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`
}
