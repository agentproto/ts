/**
 * Pieces shared by the daemon hosts that run work in CHILD SESSIONS: the
 * review host (`review-reviewer-host.ts`) and the jury host
 * (`jury-juror-host.ts`). Both spawn through `spawnAgentSession`, wait with
 * `monitorSessionWait`, refuse OpenRouter routing, skip a wallet a provider
 * has already declared empty, and read the answer of a finished turn off the
 * session's typed transcript.
 */

import { getAuthProfile, type AuthProfile } from "@agentproto/auth"
import type { SessionsRegistry } from "./types.js"
import type { SpawnAgentSessionInput } from "../spawn/session-spawn.js"
import { getHarnessPreset, type HarnessPreset } from "../harness-preset-store.js"
import { getUserPreset, type UserPreset } from "../user-presets.js"
import { analyzeReviewerTranscript, type ReviewerTranscript } from "../review/verdict-recovery.js"
import { openEventRecords } from "../transcripts/events-jsonl-reader.js"

/** The spawn fields a resolved preset contributes. */
export type PresetSpawnFields = Pick<SpawnAgentSessionInput, "adapter" | "model" | "access" | "preset">

export interface PresetLookups {
  getHarnessPreset?: (id: string) => Promise<HarnessPreset | undefined>
  getUserPreset?: (id: string) => Promise<UserPreset | undefined>
}

/** An errored turn whose text says the retry cannot help: bad credentials, an
 *  exhausted quota, an unknown model. Everything else that ends a turn in
 *  `error` — a dropped socket, a 5xx, an overloaded provider, or an error with
 *  no text at all — is worth one more attempt. */
const PERMANENT_ERROR_RE =
  /\b(401|403|404)\b|unauthori[sz]ed|forbidden|authentication|invalid[^.]{0,20}(api[ -]?key|credential|token|model)|usage limit|quota|insufficient|billing|model[^.]{0,30}not (found|supported)/i

export function isRetryableTurnError(message: string | undefined): boolean {
  return !message || !PERMANENT_ERROR_RE.test(message)
}

/** How long to wait for the transcript writer's async flush to land a `turn-end` record. */
export const TRANSCRIPT_FLUSH_WAIT_MS = 3_000
const TRANSCRIPT_POLL_MS = 50

export const clip = (text: string, max = 300): string => {
  const one = text.replace(/\s+/g, " ").trim()
  return one.length > max ? `${one.slice(0, max)}…` : one
}

/** Cooldown before a profile whose wallet a provider declared EMPTY is worth
 *  spawning against again. A spent usage limit / quota / balance does not
 *  refill mid-run; a rate limit does, quickly. */
export const WALLET_EXHAUSTED_COOLDOWN_MS = 15 * 60_000
export const WALLET_RATE_LIMIT_COOLDOWN_MS = 60_000

/** An error saying the AUTH PROFILE's wallet is empty — the next spawn
 *  against the same profile fails the same way. Narrower than
 *  {@link isRetryableTurnError}: this is not "don't retry the turn", it is
 *  "don't touch this wallet again for a while". */
const WALLET_EXHAUSTED_RE =
  /usage limit (reached|exceeded)|quota exceeded|insufficient(?: [a-z]+){0,2} (credit|balance|funds)|rate limit exceeded/i
const RATE_LIMIT_RE = /rate limit exceeded/i

export interface WalletCooldowns {
  /** A failed attempt whose error says the wallet is empty (or the model is
   *  rate-limited) cools the right key down. No-op for any other failure. */
  note(profileRef: string | undefined, model: string | undefined, error: string | undefined): void
  /** The cooldown blocking this attempt, if any: the whole profile first
   *  (wallet drained), then this profile's MODEL bucket (rate limit). */
  blocked(
    profileRef: string | undefined,
    model: string | undefined,
  ): { until: number; error: string; perModel: boolean } | undefined
}

/** Cooldown book. Two key shapes, deliberately: `${profileRef}` for wallet
 *  exhaustion (drains the WHOLE profile) and `${profileRef}::${model}` for a
 *  rate limit, which is per MODEL. Entries expire by `until`. */
export function createWalletCooldowns(now: () => number = Date.now): WalletCooldowns {
  const exhausted = new Map<string, { until: number; error: string }>()
  const cooldownFor = (key: string | undefined): { until: number; error: string } | undefined => {
    if (!key) return undefined
    const hit = exhausted.get(key)
    if (!hit) return undefined
    if (hit.until <= now()) {
      exhausted.delete(key)
      return undefined
    }
    return hit
  }
  return {
    note(profileRef, model, error) {
      if (!profileRef || !error || !WALLET_EXHAUSTED_RE.test(error)) return
      const rateLimited = RATE_LIMIT_RE.test(error)
      const key = rateLimited ? `${profileRef}::${model ?? ""}` : profileRef
      const cooldownMs = rateLimited ? WALLET_RATE_LIMIT_COOLDOWN_MS : WALLET_EXHAUSTED_COOLDOWN_MS
      exhausted.set(key, { until: now() + cooldownMs, error: clip(error) })
    },
    blocked(profileRef, model) {
      const whole = cooldownFor(profileRef)
      if (whole) return { ...whole, perModel: false }
      const perModel = cooldownFor(profileRef === undefined ? undefined : `${profileRef}::${model ?? ""}`)
      return perModel ? { ...perModel, perModel: true } : undefined
    },
  }
}

/** The auth profile a resolved preset would spawn under — harness presets
 *  put it in `access.profileRef` directly; user presets nest it in their own
 *  `access.profileRef`. */
export function reviewerProfileRef(fields: Pick<SpawnAgentSessionInput, "access" | "preset">): string | undefined {
  const userPreset = fields.preset as UserPreset | undefined
  return fields.access?.profileRef ?? userPreset?.access?.profileRef
}

/** The model a resolved preset would run — the spawn `model` when the preset
 *  carried one (harness presets project `defaultModel` into it), else the
 *  user preset's own. */
export function reviewerModel(fields: Pick<SpawnAgentSessionInput, "model" | "preset">): string | undefined {
  const userPreset = fields.preset as UserPreset | undefined
  return fields.model ?? userPreset?.model
}

const OPENROUTER_RE = /openrouter/i

/** What in a resolved launch would bill OpenRouter — the preset id, the model
 *  id, the auth profile id or its billing endpoint. `error` is set when the
 *  profile could not be read: the endpoint cannot be proven, so the caller
 *  must refuse rather than guess. */
export async function openRouterHits(
  presetId: string | undefined,
  spawnFields: Pick<SpawnAgentSessionInput, "adapter" | "model" | "access" | "preset">,
  lookup: (id: string) => Promise<AuthProfile | undefined> = getAuthProfile,
): Promise<{ hits: string[]; error?: string; profileRef?: string }> {
  const model = reviewerModel(spawnFields)
  const profileRef = reviewerProfileRef(spawnFields)
  let profile: AuthProfile | undefined
  if (profileRef) {
    try {
      profile = await lookup(profileRef)
    } catch (err) {
      return {
        hits: [],
        profileRef,
        error: `could not read auth profile '${profileRef}' to verify it does not bill OpenRouter (${err instanceof Error ? err.message : String(err)}).`,
      }
    }
  }
  const hits: string[] = []
  if (presetId && OPENROUTER_RE.test(presetId)) hits.push(`preset '${presetId}'`)
  if (model && OPENROUTER_RE.test(model)) hits.push(`model '${model}'`)
  if (profileRef && OPENROUTER_RE.test(profileRef)) hits.push(`auth profile '${profileRef}'`)
  if (profile && OPENROUTER_RE.test(profile.endpoint)) hits.push(`auth profile '${profile.id}' (billing endpoint '${profile.endpoint}')`)
  return { hits, ...(profileRef ? { profileRef } : {}) }
}

/** Resolve a `preset` id to spawn fields — harness preset first, then a
 *  user preset. `undefined` when neither store knows the id. */
export async function resolveReviewerPreset(
  preset: string,
  lookups: PresetLookups = {},
): Promise<PresetSpawnFields | undefined> {
  const harness = await (lookups.getHarnessPreset ?? getHarnessPreset)(preset)
  if (harness) {
    return {
      adapter: harness.harnessSlug,
      ...(harness.defaultModel !== undefined ? { model: harness.defaultModel } : {}),
      ...(harness.profileRef !== undefined ? { access: { profileRef: harness.profileRef } } : {}),
    }
  }
  const user = await (lookups.getUserPreset ?? getUserPreset)(preset)
  const adapter = user?.harness ?? user?.adapter
  if (user && adapter) return { adapter, preset: user }
  return undefined
}

/** The session's typed transcript (`events.jsonl`) for its latest turn, or
 *  `undefined` when provenance cannot be established — no transcript file, or
 *  no `turn-end` record yet (the writer flushes asynchronously, so it is
 *  polled briefly, never past `deadline` or a cancel). */
export async function readSessionTurn(
  registry: Pick<SessionsRegistry, "get">,
  sessionId: string,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<ReviewerTranscript | undefined> {
  const path = registry.get(sessionId)?.eventsPath
  if (!path) return undefined
  const until = Math.min(deadline, Date.now() + TRANSCRIPT_FLUSH_WAIT_MS)
  for (;;) {
    try {
      const records: Record<string, unknown>[] = []
      for await (const rec of await openEventRecords(path, 0)) records.push(rec)
      const transcript = analyzeReviewerTranscript(records)
      if (transcript.turnEnded) return transcript
    } catch {
      // not on disk yet
    }
    if (signal?.aborted || Date.now() >= until) return undefined
    await new Promise((resolve) => setTimeout(resolve, TRANSCRIPT_POLL_MS))
  }
}
