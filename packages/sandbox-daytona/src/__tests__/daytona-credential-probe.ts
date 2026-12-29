/**
 * Runtime credential probe for the Daytona integration suite: can
 * DAYTONA_API_KEY actually authenticate? A key that is present but dead is
 * worse than no key (a presence-only gate would open the suite and fail on
 * every run). One cheap authenticated GET on the sandbox list, once per
 * process, never provisioning anything. Same three-branch rule as the Box and
 * e2b probes: a definitive "bad key / no credit" (401/402/403, or a 429 whose
 * body says quota exhaustion) skips loudly; anything else runs and fails
 * honestly. If in doubt: run.
 */
import { execFileSync } from "node:child_process"

export type CredentialProbe = { supported: boolean; reason: string }

export const TEST_OVERRIDE: { value: CredentialProbe | null } = { value: null }

let cached: CredentialProbe | null = null

/** The v2 API `@daytona/sdk` 2.x talks to (`DAYTONA_V2_API_URL` overrides the host). */
const CHILD_SCRIPT = `
const key = process.env.DAYTONA_API_KEY
if (!key) {
  console.log(JSON.stringify({ status: 401, body: "" }))
} else {
  fetch(((process.env.DAYTONA_V2_API_URL || "https://api.daytona.com").replace(/\/+$/, "")) + "/sandboxes?limit=1", {
    headers: { Authorization: "Bearer " + key },
    signal: AbortSignal.timeout(5000),
  }).then(async (res) => {
    const body = await res.text().catch(() => "")
    console.log(JSON.stringify({ status: res.status, body: body.slice(0, 500) }))
  }).catch((err) => {
    console.log(JSON.stringify({ status: 0, body: String((err && err.message) || err) }))
  })
}
`

/** Pure classifier. */
export function classifyDaytonaResponse(status: number, body: string): CredentialProbe {
  if (status === 0) return { supported: true, reason: "" }
  const snippet = body ? ` — ${body.slice(0, 120)}` : ""
  if (status === 401 || status === 402 || status === 403) {
    return { supported: false, reason: `DAYTONA_API_KEY rejected the credential (HTTP ${status})${snippet}` }
  }
  if (status === 429 && /quota|credit|balance|insufficient|exhaust|arrears|recharge/i.test(body)) {
    return { supported: false, reason: `DAYTONA_API_KEY cannot transact (HTTP 429 quota/credit exhaustion)${snippet}` }
  }
  return { supported: true, reason: "" }
}

export function probeDaytonaCredential(): CredentialProbe {
  if (TEST_OVERRIDE.value) return TEST_OVERRIDE.value
  if (cached) return cached
  if (!process.env.DAYTONA_API_KEY) {
    cached = { supported: false, reason: "DAYTONA_API_KEY not set" }
    return cached
  }
  try {
    const out = execFileSync(process.execPath, ["-e", CHILD_SCRIPT], {
      stdio: "pipe",
      timeout: 10_000,
      env: process.env,
    })
    const parsed = JSON.parse(out.toString()) as { status?: number; body?: string }
    cached = classifyDaytonaResponse(parsed.status ?? 0, parsed.body ?? "")
  } catch {
    cached = { supported: true, reason: "" }
  }
  return cached
}
