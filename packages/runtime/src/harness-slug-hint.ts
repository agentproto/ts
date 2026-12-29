/**
 * Shared wording for a harness slug that can't be used: a harness agentproto
 * removed ({@link removedHarnessMessage}), one that cannot run an app's
 * sessions ({@link appHarnessMessage}), or one that didn't resolve because
 * it's actually an auth-profile id (`~/.agentproto/auth-profiles.json`), e.g.
 * `harness: "claude-team"` where `access.profileRef` was meant.
 * Used by both the cron create-time check (`cron-scheduler.ts`) and
 * `agent_start`'s fire-time error (`session-spawn.ts`) so the two messages
 * can't drift — and so neither tells the user to `agentproto install` a
 * profile id.
 *
 * The engine a session runs is its **harness**; `adapter` is its deprecated
 * alias (`../harness-alias.ts`). The unresolved-slug error code stays
 * `adapter_not_found` until the next major, so this wording is the only place
 * that has to say the right word.
 */

import { APP_BOUNDARY_META_KEY } from "./apps/boundary.js"
import { APP_AGENT_META_KEY } from "./sessions/env.js"

/**
 * Harnesses agentproto used to ship, by slug. The ONE list of removed slugs:
 * every surface that accepts a harness (spawn, restart, cron, `agentproto run`,
 * `install`, ...) words its refusal from here. Never an alias: a removed slug is
 * refused, not redirected, because the replacement bills another login.
 */
const REMOVED_HARNESSES: ReadonlyMap<string, { was: string; replacedBy: string; note: string }> = new Map(
  ["gemini", "gemini-cli"].map(slug => [
    slug,
    {
      was: "the Gemini CLI",
      replacedBy: "antigravity",
      note:
        "It runs Gemini models through `agy acp` with your Google login, not a Gemini API key: " +
        "run `agentproto install antigravity`, then `agy` once to sign in.",
    },
  ]),
)

/** Why a removed harness slug is refused and what to use instead, or
 *  undefined for any other slug. */
export function removedHarnessMessage(slug: string): string | undefined {
  const removed = REMOVED_HARNESSES.get(slug)
  if (!removed) return undefined
  return (
    `harness "${slug}" (${removed.was}) was removed from agentproto. ` +
    `Use harness "${removed.replacedBy}" instead. ${removed.note}`
  )
}

/**
 * Harnesses that cannot run an app's sessions yet, by slug, with the reason
 * the refusal gives. Only app sessions are concerned: a session the user starts
 * runs on them as usual.
 */
const APP_UNSUPPORTED_HARNESSES: ReadonlyMap<string, string> = new Map([
  [
    "hermes",
    "a Hermes session shares state from the user's own Hermes home. " +
      "Support returns once an app session gets its own",
  ],
])

/** Refusal code of a spawn that {@link appHarnessMessage} refuses. */
export const APP_HARNESS_UNSUPPORTED = "app_harness_unsupported"

/** Why an app's session cannot run on this harness and what to use instead, or
 *  undefined when it can. For a caller that already knows it serves an app. */
export function appHarnessMessage(slug: string): string | undefined {
  const reason = APP_UNSUPPORTED_HARNESSES.get(slug)
  if (reason === undefined) return undefined
  return (
    `app sessions do not run on harness "${slug}": ${reason}. ` +
    'Choose another agent for this app, for example harness "claude-code" or "codex".'
  )
}

/**
 * {@link appHarnessMessage} for a recorded session, read from its `meta`.
 * Reads the presence of the keys, not their content: a session whose recorded
 * boundary no longer parses is still an app's, and so is one whose zones the
 * host could not enforce.
 */
export function recordedAppHarnessMessage(
  slug: string,
  meta: Readonly<Record<string, string>> | undefined,
): string | undefined {
  const ofApp = meta?.[APP_BOUNDARY_META_KEY] !== undefined || meta?.[APP_AGENT_META_KEY] !== undefined
  return ofApp ? appHarnessMessage(slug) : undefined
}

/** Why a recorded session cannot be started again on its harness, or undefined. */
export function unusableHarnessMessage(
  slug: string,
  meta: Readonly<Record<string, string>> | undefined,
): string | undefined {
  return removedHarnessMessage(slug) ?? recordedAppHarnessMessage(slug, meta)
}

export type AuthProfileLookup = (id: string) => Promise<{ endpoint?: string } | undefined>

/**
 * The corrective hint when `slug` names an existing auth profile, else
 * undefined. A lookup failure counts as "not a profile" — this only words
 * an error, it must never replace one.
 */
export async function authProfileAsHarnessHint(
  slug: string,
  getAuthProfile: AuthProfileLookup | undefined,
): Promise<string | undefined> {
  const profile = await getAuthProfile?.(slug).catch(() => undefined)
  if (!profile) return undefined
  return (
    `'${slug}' is an auth profile${profile.endpoint ? ` (endpoint '${profile.endpoint}')` : ""}, ` +
    `not a harness; use harness: 'claude-code' (or the harness that bills that endpoint) ` +
    `with access.profileRef: '${slug}' (or presetId).`
  )
}

/**
 * The route/gateway ids the Anthropic-gateway presets (`~agentproto/provider-presets`)
 * know — the same set `agent_start.route.gateway` and a model ref's leading
 * segment (`opencode-go/glm-5.3`, `openai/gpt-4o@openrouter`) address. A cheap
 * STATIC list on purpose (issue #1647's `adapter_not_found` report): no catalog
 * lookup on the error path. These ids come from `ANTHROPIC_GATEWAY_PRESETS`.
 * The shared `opencode` id gets harness-install guidance when used as a harness.
 */
const KNOWN_GATEWAY_IDS: ReadonlySet<string> = new Set([
  "moonshot",
  "openrouter",
  "requesty",
  "opencode-go",
  "deepseek",
  "xai-anthropic",
  "llm-endpoint",
  "xai",
  "openai",
  "openai-direct",
  "mistral",
  "groq",
  "nebius",
  "huggingface",
  "deepinfra",
])

/**
 * The corrective hint when `slug` names a route/gateway id rather than an
 * installed harness — e.g. `harness: "opencode-go"` when `opencode-go` is a
 * MODEL/route (`opencode-go/glm-5.3`) billed through the `opencode` harness.
 * Undefined for a genuinely-unknown slug (the generic "install it" wording
 * stands). Mirrors {@link authProfileAsHarnessHint}'s shape (issue #1647).
 */
export function gatewayAsHarnessHint(slug: string): string | undefined {
  if (!KNOWN_GATEWAY_IDS.has(slug)) return undefined
  return (
    `'${slug}' is a model/route (gateway), not a harness; ` +
    `use agent: '<installed-harness>' with model: '${slug}/<id>' and ` +
    `route: {gateway: '${slug}'}.`
  )
}

/**
 * `agent_start` with no `harness`/`adapter`/`presetId`: name the installed
 * harnesses so the caller can pick one without a separate `adapter_list`.
 * Omitted lister (or an empty/failed listing) keeps the plain refusal.
 */
export async function missingHarnessMessage(
  listAgentAdapters?: () => Promise<Array<{ slug: string }>>,
): Promise<string> {
  const installed = await listAgentAdapters?.().catch(() => undefined)
  const hint =
    installed && installed.length > 0
      ? ` Installed harnesses: ${installed.map(a => a.slug).sort().join(", ")}.`
      : ""
  return `agent_start: harness is required unless the selected preset provides one.${hint}`
}
