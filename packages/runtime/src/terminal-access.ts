/**
 * Access-profile pinning for a PTY (`kind: "terminal"`) session.
 *
 * An agent-cli spawn resolves its named `access.profileRef` into a billing
 * credential (`resolveAccessProfileAuth`). A raw `sessions terminal -- claude`
 * used to inherit the daemon's ambient login instead, so an operator could not
 * say "this TUI bills the Acme subscription / the OpenCode Go key". This
 * helper runs the SAME resolver against the harness the argv launches and
 * turns the result into what a PTY can consume: the env to set, the env to
 * scrub, and the non-secret `accessProfile` echo for the descriptor.
 */

import type { AgentAdapterResolver } from "./http/http-adapter-types.js"
import { conversationTerminalSlugFor } from "./conversations/conversation-store.js"
import type { resolveAccessProfileAuth } from "./spawn/session-spawn.js"
import type { SessionAccessProfileEcho } from "./sessions/types.js"

export interface TerminalAccessResolved {
  ok: true
  env: Record<string, string>
  unsetEnv: string[]
  echo: SessionAccessProfileEcho
  /** See `AccessProfileAuthResult.warning`. */
  warning?: string
}

export interface TerminalAccessRefused {
  ok: false
  code: "access_profile_unsupported_argv" | "adapter_not_found" | string
  message: string
}

/** `--model X` / `--model=X` (also `-m`) from a provider TUI argv, last one wins. */
export function modelFromArgv(argv: string[]): string | undefined {
  let found: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ""
    if (a === "--model" || a === "-m") {
      const v = argv[i + 1]
      if (v && !v.startsWith("-")) found = v
    } else if (a.startsWith("--model=")) {
      const v = a.slice("--model=".length)
      if (v) found = v
    }
  }
  return found
}

export async function resolveTerminalAccess(input: {
  argv: string[]
  profileRef: string
  model?: string
  resolveAgentAdapter: AgentAdapterResolver
  /** Test seam; defaults to the real profile resolver. */
  resolveProfile?: typeof resolveAccessProfileAuth
}): Promise<TerminalAccessResolved | TerminalAccessRefused> {
  const adapter = conversationTerminalSlugFor({ argv: input.argv })
  if (!adapter) {
    return {
      ok: false,
      code: "access_profile_unsupported_argv",
      message:
        `an access profile can only be pinned on a provider TUI (claude, codex, opencode, …); ` +
        `"${input.argv[0] ?? ""}" is not one the daemon recognises.`,
    }
  }
  const resolved = await input.resolveAgentAdapter(adapter)
  if (!resolved) {
    return { ok: false, code: "adapter_not_found", message: `no adapter "${adapter}" to resolve the profile against.` }
  }
  // Loaded lazily: session-spawn.ts sits in a deep import cycle with the
  // modules that import this one, and a static import here changes module
  // init order enough to break unrelated spawn paths (cwd resolution).
  const model = input.model ?? modelFromArgv(input.argv)
  const resolveProfile =
    input.resolveProfile ?? (await import("./spawn/session-spawn.js")).resolveAccessProfileAuth
  const result = await resolveProfile({
    adapter,
    profileRef: input.profileRef,
    authDescriptor: resolved.authDescriptor,
    ...(model ? { model } : {}),
    ...(resolved.defaultModel ? { defaultModel: resolved.defaultModel } : {}),
  })
  if (!result.ok) return { ok: false, code: result.code, message: result.message }
  const spec = result.authSpec
  // A gateway route needs a `base_url` the client must be pointed at (agent-cli
  // threads it into adapter options). A PTY has no such channel, so pinning the
  // credential alone would bill the profile while the TUI talks to the vendor's
  // default endpoint: refuse instead of mis-routing.
  if (spec?.baseUrl !== undefined || result.resolvedRouteGateway !== undefined) {
    return {
      ok: false,
      code: "access_profile_unsupported_route",
      message:
        `profile "${input.profileRef}" resolves to a gateway route that needs its own endpoint; ` +
        `a PTY cannot be pointed at one. Use an agent session, or a profile that bills the harness's direct endpoint.`,
    }
  }
  const env: Record<string, string> = { ...(spec?.extraEnv ?? {}) }
  // Claude Code reading its own login renews it; a token handed to it does not renew.
  if (spec?.nativeLogin) Object.assign(env, spec.nativeLogin.env)
  else if (spec?.credential !== undefined && spec.setEnv) env[spec.setEnv] = spec.credential
  return {
    ok: true,
    env,
    unsetEnv: [...(spec?.unsetEnv ?? []), ...(spec?.nativeLogin ? [spec.setEnv] : [])],
    echo: result.accessProfileEcho,
    ...(result.warning !== undefined ? { warning: result.warning } : {}),
  }
}
