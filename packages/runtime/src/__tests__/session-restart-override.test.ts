/**
 * Restart-with-override coverage (SPEC §4.3, build step 6) — the single path
 * for the four restart-only axes, plus the load-bearing money-safety guarantees
 * that ride the `access` axis:
 *
 *   - R1 money bug: a restart requesting a DIFFERENT named auth profile must
 *     bill/authenticate as THAT profile, never the prior descriptor's wallet
 *     and never an ambient/config fallback — even when the old wallet is still
 *     sitting in config. The regression test below locks that.
 *   - Rx/Ry eligibility: a profile whose vendor/method isn't eligible for the
 *     resolved (adapter × route) endpoint is rejected with a
 *     `RestartOverrideError` (status 400) — never silently swapped for a wallet
 *     that happens to fit.
 *   - Round-trip: each overridden axis lands on the fresh descriptor and a
 *     `session:config-changed` event is emitted for it.
 *
 * Mirrors the mock style of session-restart-auth.test.ts — `startSession` is a
 * stub that re-implements the driver's own `missing_auth_credential` fail-fast,
 * and the access-profile resolution is injected (never touches the real
 * keychain / profile store).
 */

import { describe, it, expect, vi } from "vitest"
import * as launchConfig from "../config/launch-config.js"
import * as profileAuth from "../spawn/session-spawn/profile-auth.js"

import {
  restartAgentSession,
  RestartOverrideError,
  type AccessProfileResolver,
} from "../lifecycle/restart-core.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import type { SessionEvent } from "../sessions/event-bus.js"
import type { AgentSessionLike, AgentStreamEvent } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import type { AdapterAuthDescriptor } from "../config/spawn-defaults.js"
import type { AuthProfile } from "@agentproto/auth"
import type { AcpMcpServer } from "@agentproto/acp"
import { mcpServerMountsOverrideSchema } from "../spawn/agent-start-schema.js"
import { OTHER_ROTATION_MODEL, PAID_MODEL, ROTATION_MODEL } from "./helpers/catalog-models.js"

let acpCounter = 0
function fakeAgentSession(): AgentSessionLike {
  return {
    sessionId: `acp_${acpCounter++}`,
    async *send(): AsyncIterable<AgentStreamEvent> {
      return
    },
    async cancel() {},
    async close() {},
  }
}

type CapturedStart = {
  auth?: {
    mode: "subscription" | "api-key"
    credential?: string
    setEnv: string
    unsetEnv: string[]
    explicit: boolean
    enforce: "always" | "when-configured"
  }
  model?: string
  effort?: string
  mode?: string
  mcpServers?: AcpMcpServer[]
}

/** Adapter resolver whose `startSession` replicates the driver's own
 *  `missing_auth_credential` fail-fast (an ENGAGED spec with no credential
 *  throws) and records what it was handed. */
function makeResolver(descriptor: AdapterAuthDescriptor | undefined): {
  resolver: AgentAdapterResolver
  captured: CapturedStart[]
} {
  const captured: CapturedStart[] = []
  const resolver: AgentAdapterResolver = async () => ({
    startSession: async (o: CapturedStart) => {
      const authSpec = o.auth
      const engaged = !!authSpec && (authSpec.enforce === "always" || authSpec.explicit === true)
      if (authSpec && engaged && !authSpec.credential) {
        throw new Error(
          `missing_auth_credential: auth mode "${authSpec.mode}" requires an explicit credential`,
        )
      }
      captured.push({
        auth: authSpec,
        model: o.model,
        effort: o.effort,
        mode: o.mode,
        ...(o.mcpServers !== undefined ? { mcpServers: o.mcpServers } : {}),
      })
      return fakeAgentSession()
    },
    commandPreview: "mock-adapter",
    ...(descriptor ? { authDescriptor: descriptor } : {}),
  })
  return { resolver, captured }
}

const CLAUDE_CODE_DESC: AdapterAuthDescriptor = {
  provider: "anthropic",
  authEnforce: "always",
  authSubscription: {
    setEnv: "CLAUDE_CODE_OAUTH_TOKEN",
    conflictEnv: ["ANTHROPIC_AUTH_TOKEN"],
    unsetEnvAdd: ["CLAUDE_CODE_USE_BEDROCK", "ANTHROPIC_BASE_URL"],
  },
}
const CODEX_DESC: AdapterAuthDescriptor = { provider: "openai" }

/** Injected profile resolver returning a fixed table. */
function profileResolver(
  table: Record<string, { profile: AuthProfile; credential?: string }>,
): AccessProfileResolver {
  return async (ref: string) => table[ref]
}

function spawnClaudeSubSession(registry: ReturnType<typeof createSessionsRegistry>) {
  return registry.spawnAgent({
    workspaceSlug: "default",
    cwd: "/tmp",
    agentSession: fakeAgentSession(),
    adapterSlug: "claude-code",
    auth: {
      mode: "subscription",
      fingerprint: "subscription · sk-ant-oat…OLD1",
      provider: "anthropic",
      credentialSource: "explicit-config",
      setEnv: "CLAUDE_CODE_OAUTH_TOKEN",
    },
  })
}

describe("mcpServerMountsOverrideSchema — the shape both restart transports validate against", () => {
  it("accepts a well-formed list (http entry with ref, stdio entry with command ref)", () => {
    const parsed = mcpServerMountsOverrideSchema.safeParse([
      { name: "agentproto", transport: "http", ref: "http://127.0.0.1:9211/mcp?allowTools=new" },
      { name: "chrome", transport: "stdio", ref: "npx", args: ["-y", "chrome-devtools-mcp"] },
    ])
    expect(parsed.success).toBe(true)
  })

  it("rejects an http entry with no ref — it could never be mounted (clear per-entry message)", () => {
    const parsed = mcpServerMountsOverrideSchema.safeParse([
      { name: "agentproto", transport: "http", headers: { Authorization: "Bearer x" } },
    ])
    expect(parsed.success).toBe(false)
    expect(JSON.stringify(parsed.error?.issues)).toMatch(/agentproto.*requires a .ref./)
  })

  it("rejects a stdio entry with no ref (no command to launch)", () => {
    const parsed = mcpServerMountsOverrideSchema.safeParse([
      { name: "chrome", transport: "stdio", args: ["-y"] },
    ])
    expect(parsed.success).toBe(false)
  })

  it("rejects a non-array or entry with a bad transport", () => {
    expect(mcpServerMountsOverrideSchema.safeParse({ name: "x" }).success).toBe(false)
    expect(
      mcpServerMountsOverrideSchema.safeParse([{ name: "x", transport: "carrier-pigeon", ref: "y" }])
        .success,
    ).toBe(false)
  })
})

describe("restartAgentSession — restart-with-override (step 6)", () => {
  it("uses the protected profile's inferred route and reports its warning", async () => {
    const { resolver } = makeResolver(CLAUDE_CODE_DESC)
    const registry = createSessionsRegistry({ persist: false })
    const prev = spawnClaudeSubSession(registry)
    const pick = vi.spyOn(profileAuth, "resolveAccessProfileAuth").mockResolvedValue({
      ok: true,
      accessIdentity: "approved-profile",
      accessProfileEcho: { profileRef: "gateway-key", endpoint: "openrouter", method: "api-key" },
      resolvedRouteGateway: "openrouter",
      warning: "Profile resolution warning",
    })
    const launch = vi.spyOn(launchConfig, "buildRouteAwareLaunchConfig")
    const notice = vi.spyOn(registry, "recordNotice")
    try {
      const result = await restartAgentSession(registry, resolver, prev, {
        forceAgentResume: true,
        overrides: { access: { profileRef: "gateway-key" } },
        recheckAccess: async () => {},
      })
      expect(launch).toHaveBeenCalledWith(expect.objectContaining({ route: { gateway: "openrouter" } }))
      expect(result.desc.route).toEqual({ gateway: "openrouter" })
      expect(notice).toHaveBeenCalledWith(result.desc.id, "session_restart: Profile resolution warning")
    } finally {
      notice.mockRestore()
      launch.mockRestore()
      pick.mockRestore()
      registry.shutdown()
    }
  })

  it("R1 money bug: an access override bills the REQUESTED profile, never the prior wallet even when it's still in config", async () => {
    const { resolver, captured } = makeResolver(CLAUDE_CODE_DESC)
    const registry = createSessionsRegistry({ persist: false })
    // Prior session ran on the Claude-Max SUBSCRIPTION wallet.
    const prev = spawnClaudeSubSession(registry)

    const requested: AuthProfile = {
      id: "work-anthropic-key",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "kc:work-anthropic-key",
      label: "Work Anthropic key",
    }

    const restarted = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      // The prior subscription wallet is STILL sitting in config — the override
      // must NOT fall back to it.
      loadDefaultsConfig: async () => ({
        adapters: { "claude-code": { auth: { token: "sk-ant-oat01-PRIORWALLET9999" } } },
      }),
      overrides: { access: { profileRef: "work-anthropic-key" } },
      resolveAccessProfile: profileResolver({
        "work-anthropic-key": { profile: requested, credential: "sk-ant-api03-REQUESTED4242" },
      }),
    })

    // Authenticated as the REQUESTED api-key profile, not the prior subscription.
    expect(captured[0]?.auth).toMatchObject({
      mode: "api-key",
      credential: "sk-ant-api03-REQUESTED4242",
      setEnv: "ANTHROPIC_API_KEY",
      explicit: true,
    })
    // Never the prior wallet's credential or its env var.
    expect(captured[0]?.auth?.credential).not.toBe("sk-ant-oat01-PRIORWALLET9999")
    expect(captured[0]?.auth?.setEnv).not.toBe("CLAUDE_CODE_OAUTH_TOKEN")

    // Descriptor echoes the new billing + the attached profile identity.
    expect(restarted.desc.auth).toMatchObject({
      mode: "api-key",
      provider: "anthropic",
      credentialSource: "explicit-config",
      setEnv: "ANTHROPIC_API_KEY",
      fingerprint: "api-key · sk-ant-api…4242",
    })
    expect(restarted.desc.accessProfile).toEqual({
      profileRef: "work-anthropic-key",
      label: "Work Anthropic key",
      endpoint: "anthropic",
      method: "api-key",
    })
  })

  it("an access-only restart keeps the session's posture (the wallet moves, the posture doesn't)", async () => {
    const { resolver } = makeResolver(CLAUDE_CODE_DESC)
    const registry = createSessionsRegistry({ persist: false })
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession(),
      adapterSlug: "claude-code",
      posture: "plan",
      auth: {
        mode: "subscription",
        fingerprint: "subscription · sk-ant-oat…OLD1",
        provider: "anthropic",
        credentialSource: "explicit-config",
        setEnv: "CLAUDE_CODE_OAUTH_TOKEN",
      },
    })

    const restarted = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      // ONLY the wallet moves: the posture (what the agent may DO) is
      // carried forward untouched, so switching profiles never silently
      // changes the session's permission posture.
      overrides: { access: { profileRef: "work-anthropic-key" } },
      resolveAccessProfile: profileResolver({
        "work-anthropic-key": {
          profile: {
            id: "work-anthropic-key",
            endpoint: "anthropic",
            method: "api-key",
            credentialRef: "kc:work-anthropic-key",
            label: "Work Anthropic key",
          },
          credential: "sk-ant-api03-REQUESTED4242",
        },
      }),
    })

    expect(restarted.desc.posture).toBe("plan")
    expect(restarted.desc.accessProfile?.profileRef).toBe("work-anthropic-key")
  })

  it("switching between two subscription-vendor profiles re-resolves the OAuth bearer for the new one", async () => {
    const { resolver, captured } = makeResolver(CLAUDE_CODE_DESC)
    const registry = createSessionsRegistry({ persist: false })
    const prev = spawnClaudeSubSession(registry)

    const otherMax: AuthProfile = {
      id: "personal-max",
      endpoint: "anthropic",
      method: "oauth-bearer",
      credentialRef: "kc:personal-max",
      label: "Personal Max",
    }

    const restarted = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      overrides: { access: { profileRef: "personal-max" } },
      resolveAccessProfile: profileResolver({
        "personal-max": { profile: otherMax, credential: "sk-ant-oat01-PERSONAL7777" },
      }),
    })

    expect(captured[0]?.auth).toMatchObject({
      mode: "subscription",
      credential: "sk-ant-oat01-PERSONAL7777",
      setEnv: "CLAUDE_CODE_OAUTH_TOKEN",
      explicit: true,
    })
    // Subscription mode scrubs the gateway/api-key envs (money hygiene).
    expect(captured[0]?.auth?.unsetEnv).toContain("ANTHROPIC_BASE_URL")
    expect(restarted.desc.accessProfile?.profileRef).toBe("personal-max")
  })

  it("Rx: a vendor-mismatched profile is rejected with a 400 and spawns nothing", async () => {
    const { resolver, captured } = makeResolver(CLAUDE_CODE_DESC)
    const registry = createSessionsRegistry({ persist: false })
    const prev = spawnClaudeSubSession(registry)
    const before = registry.list().length

    const wrongVendor: AuthProfile = {
      id: "my-openai-key",
      endpoint: "openai",
      method: "api-key",
      credentialRef: "kc:my-openai-key",
    }

    const err = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      overrides: { access: { profileRef: "my-openai-key" } },
      resolveAccessProfile: profileResolver({
        "my-openai-key": { profile: wrongVendor, credential: "sk-proj-whatever0000" },
      }),
    }).catch(e => e)

    expect(err).toBeInstanceOf(RestartOverrideError)
    expect((err as RestartOverrideError).status).toBe(400)
    expect((err as RestartOverrideError).message).toMatch(/not eligible/)
    // No spawn happened — the reject is BEFORE startSession.
    expect(captured).toHaveLength(0)
    expect(registry.list()).toHaveLength(before)
  })

  it("Ry: a method the adapter can't present on the route is rejected with a 400", async () => {
    // A descriptor presenting api-key only (no authSubscription) — an
    // oauth-bearer profile for its own vendor is still ineligible (method gate,
    // SPEC §1c). (The real codex adapter now declares a file-based external
    // authSubscription; this synthetic descriptor keeps the api-key-only case.)
    const { resolver, captured } = makeResolver(CODEX_DESC)
    const registry = createSessionsRegistry({ persist: false })
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession(),
      adapterSlug: "codex",
      model: "gpt-5-codex",
      auth: {
        mode: "api-key",
        fingerprint: "api-key · sk-proj-…OLD1",
        provider: "openai",
        credentialSource: "providers-store",
        setEnv: "OPENAI_API_KEY",
      },
    })

    const bearerForApiKeyOnly: AuthProfile = {
      id: "openai-bearer",
      endpoint: "openai",
      method: "oauth-bearer",
      credentialRef: "kc:openai-bearer",
    }

    const err = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      overrides: { access: { profileRef: "openai-bearer" } },
      resolveAccessProfile: profileResolver({
        "openai-bearer": { profile: bearerForApiKeyOnly, credential: "tok-bearer-xyz" },
      }),
    }).catch(e => e)

    expect(err).toBeInstanceOf(RestartOverrideError)
    expect((err as RestartOverrideError).status).toBe(400)
    expect(captured).toHaveLength(0)
  })

  it("an unknown access profileRef is a 400", async () => {
    const { resolver } = makeResolver(CLAUDE_CODE_DESC)
    const registry = createSessionsRegistry({ persist: false })
    const prev = spawnClaudeSubSession(registry)

    const err = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      overrides: { access: { profileRef: "does-not-exist" } },
      resolveAccessProfile: profileResolver({}),
    }).catch(e => e)

    expect(err).toBeInstanceOf(RestartOverrideError)
    expect((err as RestartOverrideError).status).toBe(400)
    expect((err as RestartOverrideError).message).toMatch(/no auth profile/)
  })

  it("overrides apply each restart-only axis onto the fresh descriptor and emit config-changed events", async () => {
    const { resolver, captured } = makeResolver(CLAUDE_CODE_DESC)
    const bus = createSessionEventBus()
    const seen: SessionEvent[] = []
    bus.on("session:config-changed", ev => seen.push(ev))
    const registry = createSessionsRegistry({ persist: false, sessionEvents: bus })
    const prev = spawnClaudeSubSession(registry)

    const restarted = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      // No access override here, so the base auth path re-resolves the prior
      // subscription wallet from config — provide it so the fail-fast driver
      // stub gets a credential.
      loadDefaultsConfig: async () => ({
        adapters: { "claude-code": { auth: { token: "sk-ant-oat01-still9999" } } },
      }),
      overrides: {
        model: "claude-opus-4-8",
        effort: "ultracode",
        // Use the direct anthropic gateway so the prior subscription mode
        // remains valid (gateway presets like moonshot are api-key only).
        route: { gateway: "anthropic" },
        posture: "plan",
        contextProfile: "lean",
      },
    })

    // Each axis round-trips onto the new descriptor (SPEC §3.7).
    expect(restarted.desc.model).toBe("claude-opus-4-8")
    expect(restarted.desc.effort).toBe("ultracode")
    expect(restarted.desc.route).toEqual({ gateway: "anthropic" })
    expect(restarted.desc.posture).toBe("plan")
    expect(restarted.desc.contextProfile).toBe("lean")

    // model + effort are forwarded to the driver's spawn inputs.
    expect(captured[0]?.model).toBe("claude-opus-4-8")
    expect(captured[0]?.effort).toBe("ultracode")

    // One config-changed event per overridden axis, on the NEW session id.
    const axes = seen
      .filter(ev => ev.type === "session:config-changed")
      .map(ev => (ev as { axis: string }).axis)
      .sort()
    expect(axes).toEqual(["contextProfile", "effort", "model", "posture", "route"])
    for (const ev of seen) {
      expect((ev as { sessionId: string }).sessionId).toBe(restarted.desc.id)
    }
  })

  it("omitted axes are carried forward from the prior descriptor (single-axis restart never drops the rest)", async () => {
    const { resolver } = makeResolver(CLAUDE_CODE_DESC)
    const registry = createSessionsRegistry({ persist: false })
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession(),
      adapterSlug: "claude-code",
      model: "claude-opus-4-8",
      posture: "plan",
      contextProfile: "lean",
      auth: {
        mode: "subscription",
        fingerprint: "subscription · sk-ant-oat…OLD1",
        provider: "anthropic",
        credentialSource: "explicit-config",
        setEnv: "CLAUDE_CODE_OAUTH_TOKEN",
      },
    })

    const restarted = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      // Override ONLY effort; everything else must survive.
      overrides: { effort: "high" },
      loadDefaultsConfig: async () => ({
        adapters: { "claude-code": { auth: { token: "sk-ant-oat01-still9999" } } },
      }),
    })

    expect(restarted.desc.effort).toBe("high")
    expect(restarted.desc.model).toBe("claude-opus-4-8")
    expect(restarted.desc.posture).toBe("plan")
    expect(restarted.desc.contextProfile).toBe("lean")
  })

  it("a plain restart (no overrides) still emits no config-changed event", async () => {
    const { resolver } = makeResolver(CLAUDE_CODE_DESC)
    const bus = createSessionEventBus()
    const seen: SessionEvent[] = []
    bus.on("session:config-changed", ev => seen.push(ev))
    const registry = createSessionsRegistry({ persist: false, sessionEvents: bus })
    const prev = spawnClaudeSubSession(registry)

    await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      loadDefaultsConfig: async () => ({
        adapters: { "claude-code": { auth: { token: "sk-ant-oat01-still9999" } } },
      }),
    })

    expect(seen.filter(ev => ev.type === "session:config-changed")).toHaveLength(0)
  })

  it("route-only override rewrites a pinned model to match the new route", async () => {
    const { resolver, captured } = makeResolver(undefined)
    const registry = createSessionsRegistry({ persist: false })
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession(),
      adapterSlug: "claude-code",
      model: "z-ai/glm-5.2@openrouter",
      route: { gateway: "openrouter" },
    })

    const restarted = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      overrides: { route: { gateway: "requesty" } },
    })

    expect(restarted.desc.model).toBe("z-ai/glm-5.2@requesty")
    expect(restarted.desc.route).toEqual({ gateway: "requesty" })
    // The descriptor keeps the operator-facing model id; the wire model passed
    // to startSession has the route suffix stripped (providers reject it).
    expect(captured[0]?.model).toBe("z-ai/glm-5.2")
  })

  it("model-only override synthesizes a route when it conflicts with the prior route", async () => {
    const { resolver, captured } = makeResolver(undefined)
    const registry = createSessionsRegistry({ persist: false })
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession(),
      adapterSlug: "claude-code",
      model: "anthropic/claude-sonnet-5",
      route: { gateway: "openrouter" },
    })

    const restarted = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      // Same model, but the prior route is stale — reconciliation clears it.
      overrides: { model: "anthropic/claude-sonnet-5" },
    })

    expect(restarted.desc.model).toBe("anthropic/claude-sonnet-5")
    expect(restarted.desc.route).toEqual({ gateway: "anthropic" })
    // Descriptor keeps the operator-facing native vendor prefix; the wire model
    // passed to startSession is bare (fixed-provider adapters strip their own).
    expect(captured[0]?.model).toBe("claude-sonnet-5")
  })

  it("throws when both overrides contradict each other", async () => {
    const { resolver } = makeResolver(undefined)
    const registry = createSessionsRegistry({ persist: false })
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession(),
      adapterSlug: "claude-code",
      model: "z-ai/glm-5.2@openrouter",
      route: { gateway: "openrouter" },
    })

    const err = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      overrides: { model: "z-ai/glm-5.2@openrouter", route: { gateway: "requesty" } },
    }).catch(e => e)

    expect(err).toBeInstanceOf(Error)
    expect(err.message).toMatch(/pins route "openrouter" but route override is "requesty"/)
  })

  it("mcpServers override REPLACES the restarted session's mounts (never the stale list)", async () => {
    const { resolver, captured } = makeResolver(CLAUDE_CODE_DESC)
    const registry = createSessionsRegistry({ persist: false })
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession(),
      adapterSlug: "claude-code",
      // The stale baked-in allowTools query param — tonight's live incident.
      mcpServers: [
        {
          name: "agentproto",
          transport: "http",
          ref: "http://127.0.0.1:9211/mcp?callerSessionId=sess_OLD&allowTools=task_list",
        },
      ],
    })

    const restarted = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      loadDefaultsConfig: async () => ({
        adapters: { "claude-code": { auth: { token: "sk-ant-oat01-still9999" } } },
      }),
      overrides: {
        mcpServers: [
          {
            name: "agentproto",
            transport: "http",
            // The refresh: same mount, NOW bearing the new tool allowlist.
            ref: "http://127.0.0.1:9211/mcp?allowTools=task_create,task_update,task_claim",
          },
        ],
      },
    })

    // The fresh descriptor carries the NEW list, not the stale one.
    expect(restarted.desc.mcpServers).toHaveLength(1)
    expect(restarted.desc.mcpServers?.[0]?.ref).toBe(
      "http://127.0.0.1:9211/mcp?allowTools=task_create,task_update,task_claim",
    )
    expect(JSON.stringify(restarted.desc.mcpServers)).not.toContain("sess_OLD")
    // The adapter's spawn inputs received the same replacement.
    expect(captured[0]?.mcpServers).toEqual(
      restarted.desc.mcpServers,
    )
  })

  it("an mcpServers override with no daemonMcpUrl still replaces the list (passed through untouched)", async () => {
    const { resolver, captured } = makeResolver(CLAUDE_CODE_DESC)
    const registry = createSessionsRegistry({ persist: false })
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession(),
      adapterSlug: "claude-code",
      mcpServers: [
        { name: "agentproto", transport: "http", ref: "http://127.0.0.1:9211/mcp?allowTools=old" },
      ],
    })

    const replaced: AcpMcpServer[] = [
      { name: "agentproto", transport: "http", ref: "http://127.0.0.1:9211/mcp?allowTools=new" },
    ]
    const restarted = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      loadDefaultsConfig: async () => ({
        adapters: { "claude-code": { auth: { token: "sk-ant-oat01-still9999" } } },
      }),
      overrides: { mcpServers: replaced },
    })

    expect(restarted.desc.mcpServers).toEqual(replaced)
    expect(captured[0]?.mcpServers).toEqual(replaced)
  })

  it("an override self-mount targeting the daemon is re-stamped with the NEW session's callerSessionId", async () => {
    const { resolver, captured } = makeResolver(CLAUDE_CODE_DESC)
    const registry = createSessionsRegistry({ persist: false })
    const daemonUrl = "http://127.0.0.1:9211/mcp"
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession(),
      adapterSlug: "claude-code",
      mcpServers: [
        {
          name: "agentproto",
          transport: "http",
          ref: `${daemonUrl}?allowTools=old`,
        },
      ],
    })
    // Stamp the carried list the way a real spawn did — with prev's OWN id —
    // so the restart's strip/re-stamp pass has a genuine stale stamp to work
    // with (prev.id is minted by the registry, hence the post-spawn patch).
    prev.mcpServers = [
      {
        name: "agentproto",
        transport: "http",
        ref: `${daemonUrl}?callerSessionId=${prev.id}&allowTools=old`,
      },
    ]

    const restarted = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      daemonMcpUrl: daemonUrl,
      loadDefaultsConfig: async () => ({
        adapters: { "claude-code": { auth: { token: "sk-ant-oat01-still9999" } } },
      }),
      // Same mount, refreshed allowlist, NO callerSessionId — the daemon knows.
      overrides: {
        mcpServers: [
          { name: "agentproto", transport: "http", ref: `${daemonUrl}?allowTools=new` },
        ],
      },
    })

    const ref = restarted.desc.mcpServers?.[0]?.ref
    expect(ref).toContain("allowTools=new")
    expect(ref).toContain(`callerSessionId=${restarted.desc.id}`)
    expect(ref).not.toContain(prev.id)
    expect(captured[0]?.mcpServers?.[0]?.ref).toBe(ref)
  })

  it("an empty mcpServers override explicitly clears every mount", async () => {
    const { resolver } = makeResolver(CLAUDE_CODE_DESC)
    const registry = createSessionsRegistry({ persist: false })
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession(),
      adapterSlug: "claude-code",
      mcpServers: [
        { name: "agentproto", transport: "http", ref: "http://127.0.0.1:9211/mcp?allowTools=old" },
      ],
    })

    const restarted = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      loadDefaultsConfig: async () => ({
        adapters: { "claude-code": { auth: { token: "sk-ant-oat01-still9999" } } },
      }),
      overrides: { mcpServers: [] },
    })

    expect(restarted.desc.mcpServers).toEqual([])
  })

  it("emits config-changed for mcpServers REDACTED — headers/env/credentialRef never reach the event bus", async () => {
    const { resolver } = makeResolver(CLAUDE_CODE_DESC)
    const bus = createSessionEventBus()
    const seen: SessionEvent[] = []
    bus.on("session:config-changed", ev => seen.push(ev))
    const registry = createSessionsRegistry({ persist: false, sessionEvents: bus })
    const prev = spawnClaudeSubSession(registry)

    await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      loadDefaultsConfig: async () => ({
        adapters: { "claude-code": { auth: { token: "sk-ant-oat01-still9999" } } },
      }),
      overrides: {
        mcpServers: [
          {
            name: "secret-mount",
            transport: "http",
            ref: "https://example.com/mcp",
            headers: { Authorization: "Bearer sk-live-SECRET9999" },
            env: { TOKEN: "sk-live-SECRET9999" },
            credentialRef: "kc:whatever",
          },
        ],
      },
    })

    const ev = seen.find(e => e.type === "session:config-changed" && (e as { axis?: string }).axis === "mcpServers") as
      | { value: AcpMcpServer[] }
      | undefined
    expect(ev).toBeDefined()
    expect(ev?.value).toEqual([
      { name: "secret-mount", transport: "http", ref: "https://example.com/mcp" },
    ])
    expect(JSON.stringify(ev)).not.toContain("SECRET9999")
    expect(JSON.stringify(ev)).not.toContain("credentialRef")
    // But the stored descriptor keeps the full entry (its privileged surface).
  })

  it("no mcpServers override still carries the prior list forward verbatim", async () => {
    const { resolver } = makeResolver(CLAUDE_CODE_DESC)
    const registry = createSessionsRegistry({ persist: false })
    const carried: AcpMcpServer[] = [
      { name: "agentproto", transport: "http", ref: "http://127.0.0.1:9211/mcp?allowTools=old" },
    ]
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession(),
      adapterSlug: "claude-code",
      mcpServers: carried,
    })

    const restarted = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      loadDefaultsConfig: async () => ({
        adapters: { "claude-code": { auth: { token: "sk-ant-oat01-still9999" } } },
      }),
    })

    expect(restarted.desc.mcpServers).toEqual(carried)
  })

  it("leaves model and route untouched when neither is overridden", async () => {
    const { resolver, captured } = makeResolver(undefined)
    const registry = createSessionsRegistry({ persist: false })
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession(),
      adapterSlug: "claude-code",
      model: "z-ai/glm-5.2@openrouter",
      route: { gateway: "openrouter" },
    })

    const restarted = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      overrides: { effort: "high" },
    })

    expect(restarted.desc.model).toBe("z-ai/glm-5.2@openrouter")
    expect(restarted.desc.route).toEqual({ gateway: "openrouter" })
    // Wire model has the route suffix stripped before it reaches the adapter.
    expect(captured[0]?.model).toBe("z-ai/glm-5.2")
  })
})

describe("restartAgentSession - model policy", () => {
  function spawnPolicied(registry: ReturnType<typeof createSessionsRegistry>, modelPolicy: { allow?: string[]; block?: string[] }) {
    return registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession(),
      adapterSlug: "opencode",
      model: OTHER_ROTATION_MODEL,
      modelPolicy,
    })
  }

  it("refuses a model override that is in a blocked list, before any adapter starts", async () => {
    const { resolver, captured } = makeResolver(undefined)
    const registry = createSessionsRegistry({ persist: false })
    const prev = spawnPolicied(registry, { block: ["default-rotation"] })

    await expect(
      restartAgentSession(registry, resolver, prev, {
        forceAgentResume: true,
        overrides: { model: ROTATION_MODEL },
      }),
    ).rejects.toBeInstanceOf(RestartOverrideError)
    expect(captured).toHaveLength(0)
  })

  it("refuses an uncataloged model override when the policy has an allow list", async () => {
    const { resolver } = makeResolver(undefined)
    const registry = createSessionsRegistry({ persist: false })
    const prev = spawnPolicied(registry, { allow: ["default-rotation"] })

    await expect(
      restartAgentSession(registry, resolver, prev, {
        forceAgentResume: true,
        overrides: { model: "acme/not-in-any-list" },
      }),
    ).rejects.toThrow(/model policy/)
  })

  it("allows a model override inside the policy and carries the policy onto the new descriptor", async () => {
    const { resolver } = makeResolver(undefined)
    const registry = createSessionsRegistry({ persist: false })
    const prev = spawnPolicied(registry, { allow: ["default-rotation"] })

    const restarted = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      overrides: { model: ROTATION_MODEL },
    })
    expect(restarted.desc.model).toBe(ROTATION_MODEL)
    expect(restarted.desc.modelPolicy).toEqual({ allow: ["default-rotation"] })
  })

  it("a no-policy session restarts onto any model", async () => {
    const { resolver } = makeResolver(undefined)
    const registry = createSessionsRegistry({ persist: false })
    const prev = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession(),
      adapterSlug: "opencode",
      model: ROTATION_MODEL,
    })
    const restarted = await restartAgentSession(registry, resolver, prev, {
      forceAgentResume: true,
      overrides: { model: PAID_MODEL },
    })
    expect(restarted.desc.model).toBe(PAID_MODEL)
  })
})
