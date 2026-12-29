#!/usr/bin/env node
/**
 * Hygiene check: a PR opened under the shared `agentiknet` account must carry
 * the rendered agentproto provenance footer, with a bounded GRACE PERIOD.
 *
 * Why a grace period: every lane that stamps the footer does it AFTER the PR
 * exists. The gh shim (`gh-provenance-shim.ts`), the daemon `pr_open` lane and
 * the `command_execute` stamper all run `gh pr create` first and PATCH the
 * footer on afterwards; the daemon reconciler waits for the session's
 * turn-end; the cloud reviewer stamps a footer-less PR several minutes later.
 * So the PR's `opened` event always fires on a body without one, and a check
 * that reads the body once (~20-50 s after `opened`) goes red on PRs whose
 * footer lands a few minutes later (agentproto/ts#2541, #2542: footer at
 * +5m21s and +5m58s). The `pull_request` trigger includes `edited`, so the
 * stamping edit re-runs the check against the live body.
 *
 * A verdict is also only published for the latest PR revision: before
 * returning, the check re-reads the PR's live body and discards a pass/fail
 * computed from a snapshot that a newer description edit has superseded. The
 * workflow's per-PR concurrency group cancels in-flight older runs too.
 *
 * Not a permanent weakening: the check still fails when the footer is absent
 * once the grace period is over. Only the time it waits changes.
 *
 * Reads (env):
 *   PR_NUMBER                  PR to poll via `gh pr view` (needs GH_TOKEN)
 *   PR_BODY                    body already fetched by the caller; checked
 *                              first, but a verdict still costs one live
 *                              snapshot verification fetch
 *   PR_SNAPSHOT_UPDATED_AT     `updatedAt` fetched with PR_BODY (optional;
 *                              diagnostics only, not part of staleness)
 *   PR_SNAPSHOT_JSON           atomic `{ body, updatedAt }` fetched by caller;
 *                              takes precedence over PR_BODY
 *   PROVENANCE_GRACE_SECONDS   how long to keep polling (default 600)
 *   PROVENANCE_POLL_SECONDS    delay between polls (default 20)
 *
 * Exit 0 when the footer is present (now or within the grace period), 1 when
 * it never showed up.
 */

import { execFileSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { pathToFileURL } from "node:url"

/** A RENDERED footer (`<sub>…@agentproto-bot…`), not a bare mention of the
 *  marker in prose. Keep in sync with hasProvenanceFooter in
 *  packages/pr-provenance-core/src/pr-provenance.ts. */
export const PROVENANCE_PATTERN = /<sub>[^<]*@agentproto-bot/

export const DEFAULT_GRACE_SECONDS = 600
export const DEFAULT_POLL_SECONDS = 20

export function hasProvenanceFooter(body) {
  return typeof body === "string" && PROVENANCE_PATTERN.test(body)
}

/**
 * Poll `fetchBody` until the body carries a footer or `graceMs` has elapsed.
 * `initialBody`, when given, counts as the first observation. A failed fetch
 * is treated as "not yet" (logged via `log`), never as a verdict: the final
 * answer is only ever "a footer was seen" or "none was seen in time".
 */
export async function waitForProvenanceFooter({
  initialBody,
  fetchBody,
  graceMs = DEFAULT_GRACE_SECONDS * 1000,
  intervalMs = DEFAULT_POLL_SECONDS * 1000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  log = () => {},
}) {
  const deadline = now() + graceMs
  let attempts = 0
  if (initialBody !== undefined) {
    attempts++
    if (hasProvenanceFooter(initialBody)) return { found: true, attempts }
  }
  while (now() < deadline) {
    await sleep(Math.min(intervalMs, Math.max(0, deadline - now())))
    attempts++
    let body
    try {
      body = await fetchBody()
    } catch (err) {
      log(`fetching the PR body failed (${err instanceof Error ? err.message : String(err)}), retrying`)
      continue
    }
    if (hasProvenanceFooter(body)) return { found: true, attempts }
  }
  return { found: false, attempts }
}

export const DEFAULT_VERIFY_ATTEMPTS = 5

function canonicalBody(body) {
  return (typeof body === "string" ? body : "").replace(/\r\n/g, "\n").replace(/\n+$/, "")
}

/**
 * True when `latest`'s body differs from `previous`'s. The verdict depends
 * only on the body, so `updatedAt` going forward from comments/reviews/labels
 * is not a stale revision; normalizing line endings/trailing newlines keeps a
 * shell-stripped `PR_BODY` comparable with the JSON snapshot.
 */
export function isStaleSnapshot(previous, latest) {
  return canonicalBody(previous?.body) !== canonicalBody(latest?.body)
}

/**
 * Like `waitForProvenanceFooter`, but distinguishes snapshots by body and
 * only returns a verdict for the latest PR revision. Once the grace period
 * yields a candidate pass/fail, it re-fetches the live snapshot; if the body
 * changed in between (`isStaleSnapshot`), the old verdict is discarded and
 * the latest body is evaluated instead. Verification is bounded (with
 * `intervalMs` backoff between retries) and fails closed if it cannot confirm
 * the latest revision, so constant edits or API errors cannot spin forever
 * or publish an unverified result.
 */
export async function waitForCurrentProvenanceFooter({
  initialSnapshot,
  fetchSnapshot,
  graceMs = DEFAULT_GRACE_SECONDS * 1000,
  intervalMs = DEFAULT_POLL_SECONDS * 1000,
  maxVerificationAttempts = DEFAULT_VERIFY_ATTEMPTS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  log = () => {},
}) {
  const deadline = now() + graceMs
  let snapshot = initialSnapshot ?? null
  let attempts = snapshot ? 1 : 0
  let superseded = 0
  let verificationAttempts = 0

  for (;;) {
    // Poll while the current snapshot has no footer and the grace period is
    // still open (same grace semantics as waitForProvenanceFooter).
    while ((!snapshot || !hasProvenanceFooter(snapshot.body)) && now() < deadline) {
      await sleep(Math.min(intervalMs, Math.max(0, deadline - now())))
      attempts++
      try {
        snapshot = await fetchSnapshot()
      } catch (err) {
        log(`fetching the PR snapshot failed (${err instanceof Error ? err.message : String(err)}), retrying`)
      }
    }
    if (!snapshot) {
      attempts++
      try {
        snapshot = await fetchSnapshot()
      } catch (err) {
        log(`fetching the PR snapshot failed (${err instanceof Error ? err.message : String(err)})`)
        return { found: false, attempts, superseded }
      }
    }

    // Confirm the candidate verdict still describes the latest revision.
    // Verification is capped and backs off so an actively edited PR cannot
    // spin the check into a timeout or publish a stale green/red.
    attempts++
    verificationAttempts++
    let latest
    try {
      latest = await fetchSnapshot()
    } catch (err) {
      log(`verifying the latest PR revision failed (${err instanceof Error ? err.message : String(err)}), retrying`)
      if (verificationAttempts >= maxVerificationAttempts) {
        log(`could not verify the latest PR revision after ${verificationAttempts} attempts; failing closed`)
        return { found: false, attempts, superseded }
      }
      await sleep(intervalMs)
      continue
    }
    if (isStaleSnapshot(snapshot, latest)) {
      superseded++
      log("PR body changed since the checked snapshot; ignoring that result and evaluating the latest body")
      snapshot = latest
      if (verificationAttempts >= maxVerificationAttempts) {
        log(`PR body kept changing after ${verificationAttempts} verification attempts; failing closed`)
        return { found: false, attempts, superseded }
      }
      await sleep(intervalMs)
      continue
    }
    return { found: hasProvenanceFooter(latest.body), attempts, superseded }
  }
}

function seconds(raw, fallback) {
  if (raw === undefined || raw.trim() === "") return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function parseSnapshotJson(raw) {
  try {
    const parsed = JSON.parse(raw)
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      ("body" in parsed || "updatedAt" in parsed)
    ) {
      return {
        body: typeof parsed.body === "string" ? parsed.body : "",
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      }
    }
  } catch {
    // Fall through: older/simple callers and test mocks may hand us the raw body.
  }
  return null
}

function initialSnapshotFromEnv() {
  if (process.env.PR_SNAPSHOT_JSON !== undefined) {
    return (
      parseSnapshotJson(process.env.PR_SNAPSHOT_JSON) ?? {
        body: process.env.PR_SNAPSHOT_JSON,
        updatedAt: process.env.PR_SNAPSHOT_UPDATED_AT ?? "",
      }
    )
  }
  if (process.env.PR_BODY !== undefined) {
    return {
      body: process.env.PR_BODY,
      updatedAt: process.env.PR_SNAPSHOT_UPDATED_AT ?? "",
    }
  }
  return undefined
}

async function main() {
  const prNumber = (process.env.PR_NUMBER ?? "").trim()
  const graceS = seconds(process.env.PROVENANCE_GRACE_SECONDS, DEFAULT_GRACE_SECONDS)
  const pollS = seconds(process.env.PROVENANCE_POLL_SECONDS, DEFAULT_POLL_SECONDS)
  const initialSnapshot = initialSnapshotFromEnv()
  if (!prNumber && initialSnapshot === undefined) {
    console.error("check-provenance-footer: set PR_NUMBER (or PR_BODY/PR_SNAPSHOT_JSON)")
    process.exit(2)
  }
  const fetchSnapshot = () => {
    if (!prNumber) throw new Error("no PR_NUMBER to poll")
    const args = ["pr", "view", prNumber, "--json", "body,updatedAt"]
    if (process.env.GH_REPO) args.push("--repo", process.env.GH_REPO)
    const out = execFileSync("gh", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    })
    return parseSnapshotJson(out) ?? { body: out, updatedAt: "" }
  }
  if (initialSnapshot && !hasProvenanceFooter(initialSnapshot.body) && graceS > 0) {
    console.log(
      `No provenance footer yet; polling the PR body every ${pollS}s for up to ${graceS}s ` +
        "(every stamping lane edits the body after the PR is opened).",
    )
  }
  const result = await waitForCurrentProvenanceFooter({
    initialSnapshot,
    fetchSnapshot,
    graceMs: graceS * 1000,
    intervalMs: pollS * 1000,
    log: (msg) => console.log(msg),
  })
  if (result.superseded > 0) {
    console.log(`Ignored ${result.superseded} superseded PR revision result(s); judged the latest body.`)
  }
  if (result.found) {
    if (result.attempts > 1) console.log(`Provenance footer appeared after ${result.attempts} checks.`)
    process.exit(0)
  }
  process.exit(1)
}

// Compare real paths: run through a symlinked path, `import.meta.url` is
// already resolved and a plain compare would skip main() and exit 0.
const entry = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : ""
if (import.meta.url === entry) {
  await main()
}
