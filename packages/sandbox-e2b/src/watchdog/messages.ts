import type { NoticeKind, RecoveryReport } from "./types.js"

/** Every text the watchdog sends comes from this table, so `--messages-file` can translate or reword all of it.
 *  Notice kinds are whole messages; the other keys are the pieces they are built from.
 *  Placeholders: {sandbox} {time} {downSince} {downFor} {steps} {cooldownUntil} {detail} {action} {lostFrom} {lostTo}.
 *  Raw provider error text (for example the reason a pause failed) is inserted as received and cannot be translated. */
export const DEFAULT_MESSAGES = {
  down: "Sandbox {sandbox} stopped answering at {downSince} ({detail}). {action}",
  back: "Sandbox {sandbox} is back at {time} after {downFor}. Health is OK and its history is present. Done: {steps}.",
  "back-lost":
    "Sandbox {sandbox} is back at {time} after {downFor}, but the disk that came back is older than the freeze: what was written between {lostFrom} and {lostTo} is lost. Done: {steps}.",
  "back-unsure":
    "Sandbox {sandbox} is back at {time} after {downFor}, but the disk that came back may be older than the freeze: anything written after {lostFrom} may be missing. Check before relying on it. Done: {steps}.",
  "restart-failed": "Restart of sandbox {sandbox} FAILED at {time}. Tried: {steps}. It is still down; the next attempt is not before {cooldownUntil}.",
  "still-down":
    "Sandbox {sandbox} is STILL down: it stopped answering at {downSince} ({downFor} ago) and the restarts did not bring it back. A human is needed.",
  missing: "Sandbox {sandbox} no longer exists at the provider (not paused, not running). Nothing to restart: restore it from a snapshot.",
  // pieces
  "action-restart": "Restarting it now.",
  "action-cooldown": "Not restarting yet: the last restart was less than the cooldown ago, next attempt not before {cooldownUntil}.",
  "recovered-alone": "it recovered by itself or by hand",
  "detail-paused": "paused at the provider",
  "detail-health-failing": "health command failing",
  "detail-no-answer": "box did not answer: {error}",
  "detail-state": "state {state}, health {health}",
  "health-ok": "ok",
  "health-failing": "failing",
  "health-unmeasured": "not measured",
  "verify-detail": "health {health}, history {history}{extra}",
  "history-present": "present",
  "history-missing": "missing",
  "history-failing": "history command failing",
  "verify-failed": "verification failed",
  "step-pause": "pause",
  "step-cold-resume": "cold resume",
  "step-startup-script": "startup script",
  "step-recover": "recover",
  "step-verify": "verify",
  "step-ok": "{name} ok",
  "step-failed": "{name} failed",
  "step-failed-detail": "{name} failed ({detail})",
  "steps-none": "nothing",
  "steps-separator": ", ",
  "duration-seconds": "{n} s",
  "duration-minutes": "{n} min",
  "duration-hours": "{h} h {m} min",
} as const

export type MessageKey = keyof typeof DEFAULT_MESSAGES
export const MESSAGE_KEYS = Object.keys(DEFAULT_MESSAGES) as MessageKey[]
export type Messages = Record<MessageKey, string>

export function render(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k]! : m))
}

const STEP_KEYS: Record<string, MessageKey> = {
  pause: "step-pause",
  "cold resume": "step-cold-resume",
  "startup script": "step-startup-script",
  recover: "step-recover",
  verify: "step-verify",
}

export function describeSteps(r: RecoveryReport, t: Messages): string {
  const parts = r.steps.map(s => {
    const key = STEP_KEYS[s.name]
    const name = key ? t[key] : s.name
    if (s.ok) return render(t["step-ok"], { name })
    return s.detail ? render(t["step-failed-detail"], { name, detail: s.detail }) : render(t["step-failed"], { name })
  })
  return parts.join(t["steps-separator"]) || t["steps-none"]
}

export function formatDuration(ms: number, t: Messages): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 90) return render(t["duration-seconds"], { n: String(s) })
  const m = Math.round(s / 60)
  return m < 90 ? render(t["duration-minutes"], { n: String(m) }) : render(t["duration-hours"], { h: String(Math.floor(m / 60)), m: String(m % 60) })
}
