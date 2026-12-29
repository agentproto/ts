/**
 * The harness an app's agent runs on when nothing imposes one.
 *
 * An app imposes nothing when its AGENT.md says `model: auto` with no
 * `metadata.harness`, and the caller names no harness, model or account.
 * The runtime then tries, in this order:
 *
 *   1. the user's own choice: harnesses with a default preset
 *      (`harness_preset_set_default`);
 *   2. a harness signed in here: Claude Code, then Codex;
 *   3. an API key alone: Claude Code, Codex, then the Claude Agent SDK.
 *
 * Presets are per harness, so several may be marked: they are tried in the
 * order of {@link HARNESS_ORDER}, then in file order. A harness appears once,
 * under its best rung, so a failed subscription start never turns into API
 * billing on the same harness.
 *
 * "Present" is proved by starting: an app's session is confined, and a harness
 * that works in a terminal can still fail to start there. A candidate that does
 * not start, or whose login no longer resolves, is skipped for the next one,
 * before any prompt is sent. Any other refusal (a disabled profile behind a
 * preset, a denied spawn) ends the run with its own message: moving on would
 * bill an account the user did not pick.
 *
 * Credentials are only checked for presence here. What a candidate carries is
 * a reference (a profile id, a login source, a mode), never a token.
 */

import { getProviderKey } from "../accounts/providers-store.js"
import { listAuthProfiles, type AuthProfile } from "@agentproto/auth"
import { discoverCredentials, type DiscoveredCredential } from "../accounts/credential-discovery.js"
import { loadConfig } from "../config/config.js"
import { CLAUDE_CODE_OAUTH_SOURCE, harnessDefaultsMap, type DefaultsAdapterAuthConfig } from "../config/spawn-defaults.js"
import { listHarnessPresets, type HarnessPreset } from "../harness-preset-store.js"
import { APP_HARNESS_UNSUPPORTED } from "../harness-slug-hint.js"
import type { AgentAdapterResolver } from "../http/http-adapter-types.js"
import { isHostChosenModel } from "./host-chosen-model.js"

export interface PresentAgent {
  harness: string
  /** Why this one, in words for the user. Never holds a secret. */
  reason: string
  access?: { profileRef: string }
  auth?: DefaultsAdapterAuthConfig
  /** From the user's preset, when `access` makes the spawn skip that preset. */
  model?: string
  turnRetry?: HarnessPreset["turnRetry"]
  /** The default preset behind this choice. A spawn through `spawnAgentSession` applies it by itself; a workflow step has no such step, so it carries these settings explicitly. */
  preset?: { profileRef?: string; model?: string; turnRetry?: HarnessPreset["turnRetry"] }
}

export type PresentAgentStart = { ok: true; sessionId: string } | { ok: false; code: string; message: string }

/** Refusals that mean "this harness cannot run here", so the next one is tried. */
const TRY_NEXT_CODES: ReadonlySet<string> = new Set([
  "agent_spawn_failed",
  "app_boundary_unenforceable",
  APP_HARNESS_UNSUPPORTED,
  "auth_source_unresolved",
  "native_tools_unenforceable",
])

/** The reads behind the choice; each defaults to the real store. */
export interface PresentAgentDeps {
  listPresets?: () => Promise<HarnessPreset[]>
  listProfiles?: () => Promise<AuthProfile[]>
  discover?: () => DiscoveredCredential[]
  hasProviderKey?: (provider: string) => Promise<boolean>
  /** Harnesses whose credentials the user set in `defaults.harnesses.<slug>.auth`. */
  configuredHarnesses?: () => Promise<string[]>
}

const HARNESS_ORDER = ["claude-code", "codex", "claude-sdk"] as const

/** The harnesses an API key alone can run. `ambientEnv`: the harness reads the
 *  key from the daemon's environment itself; Claude Code never does (it would
 *  bill an API account by surprise), so it needs a stored key or a profile. */
const API_KEY_HARNESSES = [
  { harness: "claude-code", provider: "anthropic", ambientEnv: false },
  { harness: "codex", provider: "openai", ambientEnv: true },
  { harness: "claude-sdk", provider: "anthropic", ambientEnv: true },
] as const

/** True when neither the call nor the AGENT.md names a harness, a model or an
 *  account. Anything named keeps the per-agent resolution unchanged. */
export function appRunChoosesHarness(
  call: { harness?: string; adapter?: string; model?: string; access?: unknown },
  agent: { handle: { model?: unknown }; metadata?: { [k: string]: unknown } },
): boolean {
  return (
    call.harness === undefined &&
    call.adapter === undefined &&
    call.model === undefined &&
    call.access === undefined &&
    isHostChosenModel(agent.handle.model) &&
    agent.metadata?.harness === undefined &&
    agent.metadata?.adapter === undefined
  )
}

/** The candidates, best first. Says nothing about whether they start. */
export async function listPresentAgents(deps: PresentAgentDeps = {}): Promise<PresentAgent[]> {
  const [presets, allProfiles, configured] = await Promise.all([
    (deps.listPresets ?? listHarnessPresets)(),
    (deps.listProfiles ?? listAuthProfiles)(),
    (deps.configuredHarnesses ?? configuredHarnesses)(),
  ])
  const profiles = allProfiles.filter(p => p.disabled !== true)
  const found = (deps.discover ?? discoverCredentials)()
  const hasProviderKey = deps.hasProviderKey ?? (async provider => (await getProviderKey(provider)) !== undefined)

  const connected: PresentAgent[] = []
  const add = (agent: PresentAgent | undefined): void => {
    if (agent && !connected.some(c => c.harness === agent.harness)) connected.push(agent)
  }
  for (const harness of ["claude-code", "codex"] as const) {
    if (configured.includes(harness)) {
      add({ harness, reason: `its credentials are set in defaults.harnesses.${harness}.auth` })
    } else {
      add(signedIn(harness, found, profiles))
    }
  }
  for (const { harness, provider, ambientEnv } of API_KEY_HARNESSES) {
    const profile = profiles.find(p => p.method === "api-key" && p.endpoint === provider)
    if (profile) {
      add({ harness, reason: `API key of auth profile "${profile.id}"`, access: { profileRef: profile.id } })
    } else if (await hasProviderKey(provider)) {
      add({ harness, reason: `stored ${provider} API key`, auth: { mode: "api-key" } })
    } else if (ambientEnv && found.some(c => c.origin === "env" && c.endpoint === provider)) {
      add({ harness, reason: `${provider} API key in the daemon's environment` })
    }
  }

  const preferred = presets
    .filter(p => p.isDefault)
    .sort((a, b) => rank(a.harnessSlug) - rank(b.harnessSlug))
    .map((preset): PresentAgent => {
      const own = preset.profileRef === undefined ? connected.find(c => c.harness === preset.harnessSlug) : undefined
      return {
        // A preset with a profile is applied by the spawn itself; one without
        // bills the harness's own login, which Claude Code has to be told about.
        ...own,
        // Naming a profile makes the spawn skip the preset: carry its other settings.
        ...(own?.access && preset.defaultModel !== undefined ? { model: preset.defaultModel } : {}),
        ...(own?.access && preset.turnRetry !== undefined ? { turnRetry: preset.turnRetry } : {}),
        harness: preset.harnessSlug,
        ...(preset.profileRef !== undefined || preset.defaultModel !== undefined || preset.turnRetry !== undefined
          ? {
              preset: {
                ...(preset.profileRef !== undefined ? { profileRef: preset.profileRef } : {}),
                ...(preset.defaultModel !== undefined ? { model: preset.defaultModel } : {}),
                ...(preset.turnRetry !== undefined ? { turnRetry: preset.turnRetry } : {}),
              },
            }
          : {}),
        reason: `your default preset "${preset.id}"${own ? ` (${own.reason})` : ""}`,
      }
    })
  return [...preferred, ...connected.filter(c => !preferred.some(p => p.harness === c.harness))]
}

function rank(harness: string): number {
  const index = (HARNESS_ORDER as readonly string[]).indexOf(harness)
  return index === -1 ? HARNESS_ORDER.length : index
}

async function configuredHarnesses(): Promise<string[]> {
  const { defaults } = await loadConfig()
  return Object.entries(harnessDefaultsMap(defaults)).flatMap(([slug, d]) => (d.auth !== undefined ? [slug] : []))
}

function signedIn(
  harness: "claude-code" | "codex",
  found: readonly DiscoveredCredential[],
  profiles: readonly AuthProfile[],
): PresentAgent | undefined {
  // A profile names where the login lives (a Codex home, a Claude source), so it
  // wins over the login found in the daemon's own home: that one may be missing
  // for this daemon even though the profile points at a working login.
  const profile = profiles.find(
    p => p.method === "oauth-bearer" && (harness === "codex" ? p.source === "codex" : p.endpoint === "anthropic"),
  )
  if (profile) return { harness, reason: `signed in with auth profile "${profile.id}"`, access: { profileRef: profile.id } }
  if (found.some(c => c.origin === harness)) {
    return {
      harness,
      reason: harness === "codex" ? "signed in to Codex" : "signed in to Claude Code",
      auth: harness === "codex" ? { mode: "subscription" } : { mode: "subscription", source: CLAUDE_CODE_OAUTH_SOURCE },
    }
  }
  return undefined
}

export type PresentAgentRun =
  | { ok: true; sessionId: string; harness: string; reason: string }
  | { ok: false; error: string }

/**
 * The one choice both paths make: `app_run` and a workflow step whose agent
 * says `model: auto`. Walks {@link listPresentAgents} and yields each candidate
 * whose harness is installed here and reads no model from the AGENT.md, with
 * its profile, model and retry settings; a skipped one is noted in `skipped`.
 * Whether a candidate really starts is only known by starting it, which a
 * caller that spawns does (`runOnPresentAgent`).
 */
export async function* usablePresentAgents(
  resolveAgentAdapter: AgentAdapterResolver,
  deps: PresentAgentDeps | undefined,
  skipped: string[],
): AsyncGenerator<PresentAgent> {
  for (const agent of await listPresentAgents(deps)) {
    const adapter = await resolveAgentAdapter(agent.harness)
    if (!adapter) {
      skipped.push(`${agent.harness}: not installed`)
      continue
    }
    if (adapter.agentManifestOption !== undefined) {
      skipped.push(`${agent.harness}: it reads its model from the AGENT.md, which names none`)
      continue
    }
    yield agent
  }
}

/** The error when no candidate is usable: what to connect, and what was tried. */
export function noPresentAgentError(agentId: string, skipped: readonly string[]): string {
  return (
    `agent "${agentId}" leaves its harness to this machine, and no coding agent here is installed, signed in and able to start. ` +
    "Do one of these, then run again: sign in to Claude Code (`claude`, then `/login`); sign in to Codex (`codex login`); " +
    "or store an API key (`agentproto auth provider set anthropic <key>`)." +
    (skipped.length > 0 ? ` Tried: ${skipped.join("; ")}` : "")
  )
}

/** The first usable candidate for `agentId`, or the error to show. The choice a workflow step resolves to. */
export async function selectPresentAgent(
  agentId: string,
  resolveAgentAdapter: AgentAdapterResolver,
  deps?: PresentAgentDeps,
): Promise<{ ok: true; agent: PresentAgent } | { ok: false; error: string }> {
  const skipped: string[] = []
  for await (const agent of usablePresentAgents(resolveAgentAdapter, deps, skipped)) return { ok: true, agent }
  return { ok: false, error: noPresentAgentError(agentId, skipped) }
}

/** What a workflow step takes from the choice: the harness plus exactly what `app_run` hands its spawn (`access`, `auth`, `model`, `turnRetry`), with the default preset's own settings added, since only `app_run`'s spawn applies a preset by itself. */
export type StepHarnessChoice =
  | { ok: true; harness: string; reason: string; access?: { profileRef: string }; auth: { mode?: "subscription" | "api-key"; source?: string }; model?: string; turnRetry?: HarnessPreset["turnRetry"] }
  | { ok: false; error: string }

/**
 * The choice for an agent step, by the same rule as `app_run` ({@link appRunChoosesHarness}),
 * or undefined when the AGENT.md names a harness, a model or an adapter. The host refuses the
 * step when the account or login cannot be applied; nothing falls back to ambient auth.
 */
export async function chooseHarnessForStep(
  agentId: string,
  agent: { handle: { model?: unknown }; metadata?: { [k: string]: unknown } },
  resolveAgentAdapter: AgentAdapterResolver,
  deps?: PresentAgentDeps,
): Promise<StepHarnessChoice | undefined> {
  if (!appRunChoosesHarness({}, agent)) return undefined
  const selection = await selectPresentAgent(agentId, resolveAgentAdapter, deps)
  if (!selection.ok) return selection
  const { agent: pick } = selection
  const profileRef = pick.access?.profileRef ?? pick.preset?.profileRef
  const model = pick.model ?? pick.preset?.model
  const turnRetry = pick.turnRetry ?? pick.preset?.turnRetry
  return {
    ok: true,
    harness: pick.harness,
    reason: pick.reason,
    ...(profileRef !== undefined ? { access: { profileRef } } : {}),
    // Always present for a host choice: even a harness whose credentials come from the user's config needs the host to resolve them, as `app_run`'s spawn does.
    auth: { ...(pick.auth?.mode !== undefined ? { mode: pick.auth.mode } : {}), ...(pick.auth?.source !== undefined ? { source: pick.auth.source } : {}) },
    ...(model !== undefined ? { model } : {}),
    ...(turnRetry !== undefined ? { turnRetry } : {}),
  }
}

/** Start `agentId` on the first candidate that is installed and starts. */
export async function runOnPresentAgent(
  agentId: string,
  resolveAgentAdapter: AgentAdapterResolver,
  deps: PresentAgentDeps | undefined,
  start: (agent: PresentAgent) => Promise<PresentAgentStart>,
): Promise<PresentAgentRun> {
  const skipped: string[] = []
  for await (const agent of usablePresentAgents(resolveAgentAdapter, deps, skipped)) {
    const started = await start(agent)
    if (started.ok) {
      const after = skipped.length > 0 ? `; skipped ${skipped.join("; ")}` : ""
      return { ok: true, sessionId: started.sessionId, harness: agent.harness, reason: `${agent.reason}${after}` }
    }
    if (!TRY_NEXT_CODES.has(started.code)) {
      return { ok: false, error: `${started.message} (${agent.harness} was chosen: ${agent.reason})` }
    }
    skipped.push(`${agent.harness}: did not start: ${started.message}`)
  }
  return { ok: false, error: noPresentAgentError(agentId, skipped) }
}
