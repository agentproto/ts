/**
 * Tests for the `~/.agentproto/config.json` zod schema + key registry
 * (`config-schema.ts`). See `.plans/agentproto-config/PLAN.md` PR-1.
 */

import { describe, expect, it } from "vitest"
import { DEFAULT_APPROVAL_TTL_MS } from "../approvals/types.js"
import {
  agentprotoConfigSchema,
  findConfigKey,
  findUnclassifiedConfigPaths,
  redactConfigValue,
  validateConfig,
  validateConfigKeyType,
  validateConfigKeyValue,
  CONFIG_KEYS,
  CONFIG_KEYS_NOT_EXPOSED,
} from "../config/config-schema.js"
import type { AgentprotoConfig } from "../config/config.js"

describe("agentprotoConfigSchema", () => {
  it("preserves a malformed link policy for the live validator", () => {
    const apps: AgentprotoConfig["apps"] = agentprotoConfigSchema.parse({ apps: { linkPolicy: null } }).apps
    expect(apps?.linkPolicy).toBeNull()
  })

  it("accepts a realistic full config", () => {
    const full = {
      version: 1,
      daemon: {
        workspace: "/code/agentproto",
        port: 18790,
        bind: "127.0.0.1",
        allowedOrigins: ["https://app.example.com"],
        strictOrigins: false,
        label: "my-box",
        resumeSessionsOnBoot: true,
        continueInterruptedOnBoot: true,
        idleReapAfterMs: 600_000,
        crashDetectIntervalMs: 30_000,
        restartSweepIntervalMs: 0,
        turnStallAfterMs: 300_000,
      },
      tunnel: { host: "wss://tunnel.example.com/connect", autoconnect: true, e2e: false },
      features: { pty: true, llmEndpoint: false },
      pairing: { rendezvous: "wss://rdv.example.com", autoconnect: true },
      worktrees: {
        root: "/code/worktrees",
        isolation: "on-request",
        provisionConcurrency: 2,
        provisionConcurrencyByRepo: { "~/code/big": 1, monorepo: 0 },
        provisionLoadFactor: 1.5,
      },
      spawn: { attach: "always", dedupe: "always" },
      sessions: { attentionDelaySec: 60, eventsDir: "/code/sessions" },
      provenance: { wrapGh: false },
      agentsMd: { inlineMaxKb: 8 },
      titler: { enabled: true, model: "z-ai/glm-5.2@openrouter" },
      activeProfile: "local",
      profiles: {
        local: { tunnel: { host: "ws://localhost:3200/connect", autoconnect: true } },
      },
      defaults: {
        skills: ["planning"],
        options: { verbose: true },
        adapters: {
          "claude-code": {
            skills: ["planning"],
            options: { model: "sonnet" },
            auth: { mode: "subscription", source: "claude-code-oauth" },
            contextContinuity: { mode: "ask", warnAtPct: 55 },
            contextSettings: { compactAtPct: 65 },
          },
        },
        contextContinuity: { mode: "auto", warnAtPct: 50, compactAtPct: 60, continueFreshAtPct: 70, hardStopAtPct: 90 },
        contextSettings: { hardStopAtPct: 95 },
        defaultRoleDepthCutoff: 1,
        maxGrantableDelegation: 2,
        langfuseTracing: false,
        backgroundTaskWake: { enabled: true, graceMs: 20_000 },
        traceRedactor: "secrets",
        agentPromptInterrupt: false,
        messaging: { allowSiblings: false, agentInterrupt: "deny" },
        tasks: { operatorDelegates: ["label:orchestrator-brain-persistent"] },
        mcp: { deferredTools: true },
        spawn: { browser: "headless", defaultAgent: { root: "supervisor", nested: "executor" } },
      },
      acpAgents: {
        "my-agent": {
          bin: "my-agent",
          bin_args: ["acp"],
          env: { MY_AGENT_TOKEN: "set-but-not-a-real-secret" },
          resumable: true,
          models: { default: "my-model", allowed: ["my-model"] },
        },
      },
      terminalPresets: {
        proxy: { argv: ["bash"], cwd: "/code", label: "Proxy shell" },
      },
    }
    const result = agentprotoConfigSchema.safeParse(full)
    expect(result.success).toBe(true)
  })

  it("rejects a bad enum value", () => {
    const result = agentprotoConfigSchema.safeParse({ spawn: { attach: "sometimes" } })
    expect(result.success).toBe(false)
  })

  it("rejects a bad type on a nested field", () => {
    const result = agentprotoConfigSchema.safeParse({ daemon: { port: "18790" } })
    expect(result.success).toBe(false)
  })

  it("keeps unknown top-level and nested keys via passthrough", () => {
    const raw = {
      daemon: { port: 18790, somethingNew: true },
      aFutureTopLevelBlock: { nested: 1 },
    }
    const result = agentprotoConfigSchema.safeParse(raw)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.daemon).toMatchObject({ somethingNew: true })
      expect(result.data.aFutureTopLevelBlock).toEqual({ nested: 1 })
    }
  })
})

describe("daemon.deliverySupervision", () => {
  it("is a registered, writable key", () => {
    expect(findConfigKey("daemon.deliverySupervision.enabled")).toMatchObject({ writable: true, default: false })
    expect(findConfigKey("daemon.deliverySupervision.alertSessionId")?.writable).toBe(true)
  })

  it("refuses a non-boolean enabled and accepts a boolean", () => {
    const bad = validateConfig({ daemon: { deliverySupervision: { enabled: "yes" } } })
    expect(bad.ok).toBe(false)
    expect(bad.issues.some(i => i.startsWith("daemon.deliverySupervision.enabled"))).toBe(true)
    expect(validateConfig({ daemon: { deliverySupervision: { enabled: true, alertSessionId: "sess_1" } } }).ok).toBe(true)
  })
})

describe("validateConfig", () => {
  it("reports ok:true with no issues for a valid config", () => {
    expect(validateConfig({ daemon: { port: 18790 } })).toEqual({ ok: true, issues: [] })
  })

  it("reports issues with the offending path for an invalid config", () => {
    const result = validateConfig({ daemon: { port: "not-a-number" } })
    expect(result.ok).toBe(false)
    expect(result.issues.some(i => i.startsWith("daemon.port"))).toBe(true)
  })

  it("accepts a valid hostGuard.health block and rejects invalid threshold values", () => {
    expect(validateConfig({ hostGuard: { health: { warnBusySessions: 8, critBusySessions: 16, warnLoadPerCore: 2 } } })).toEqual({ ok: true, issues: [] })
    const bad = validateConfig({ hostGuard: { health: { warnBusySessions: "lots" } } })
    expect(bad.ok).toBe(false)
    expect(bad.issues.some((i) => i.includes("hostGuard.health.warnBusySessions"))).toBe(true)
  })
})

describe("pairing.pairPage", () => {
  it("is registered next to pairing.rendezvous, hot, writable, defaulting to one origin per daemon", () => {
    expect(findConfigKey("pairing.pairPage")).toMatchObject({
      apply: "hot",
      writable: true,
      section: "remote",
      default: "https://{fp}.agentproto.cloud/pair",
    })
  })

  it("validates as a URL or {fp}-in-hostname template, in the key and the whole-file schema", () => {
    for (const ok of ["https://pair.example.com/pair", "https://{fp}.agentproto.cloud/pair", "http://{fp}.localhost:3000/pair"]) {
      expect(validateConfigKeyType("pairing.pairPage", ok), ok).toEqual({ ok: true })
      expect(validateConfig({ pairing: { pairPage: ok } }).ok, ok).toBe(true)
    }
    for (const bad of ["https://agentproto.cloud/{fp}", "https://{FP}.x/pair", "https://x/pair#frag", "nope"]) {
      const r = validateConfigKeyType("pairing.pairPage", bad)
      expect(r.ok, bad).toBe(false)
      expect(r.error, bad).toMatch(/pair page/)
      expect(validateConfig({ pairing: { pairPage: bad } }).issues.join("\n"), bad).toMatch(/pairing\.pairPage: pair page/)
    }
  })
})

describe("findConfigKey — wildcard lookup", () => {
  it("resolves a concrete adapter slug against the wildcard entry", () => {
    const entry = findConfigKey("defaults.adapters.claude-code.skills")
    expect(entry?.path).toBe("defaults.adapters.*.skills")
  })

  it("resolves a concrete ACP agent slug against the wildcard entry", () => {
    const entry = findConfigKey("acpAgents.my-agent.bin")
    expect(entry?.path).toBe("acpAgents.*.bin")
  })

  it("returns undefined for an unregistered path", () => {
    expect(findConfigKey("daemon.doesNotExist")).toBeUndefined()
  })

  it("does not match a path with a different segment count", () => {
    expect(findConfigKey("defaults.adapters.claude-code")).toBeUndefined()
  })
})

describe("secret and lockout classification", () => {
  it("marks daemon.authToken secret and not writable", () => {
    const entry = findConfigKey("daemon.authToken")
    expect(entry).toMatchObject({ secret: true, writable: false })
  })

  it("marks tunnel.token secret and not writable", () => {
    const entry = findConfigKey("tunnel.token")
    expect(entry).toMatchObject({ secret: true, writable: false })
  })

  it("marks defaults.adapters.*.auth.token and .apiKey secret and not writable", () => {
    expect(findConfigKey("defaults.adapters.x.auth.token")).toMatchObject({ secret: true, writable: false })
    expect(findConfigKey("defaults.adapters.x.auth.apiKey")).toMatchObject({ secret: true, writable: false })
  })

  it("marks the daemon lockout keys not writable and not secret", () => {
    const lockoutPaths = [
      "daemon.port",
      "daemon.bind",
      "daemon.allowedOrigins",
      "daemon.frameAncestors",
      "daemon.strictOrigins",
      "sessions.eventsDir",
      "profiles",
      "activeProfile",
    ]
    for (const path of lockoutPaths) {
      const entry = findConfigKey(path)
      expect(entry?.writable, `${path} should be locked out`).toBe(false)
      expect(entry?.secret, `${path} should not be marked secret`).toBeUndefined()
    }
  })

  it("registers approvals.humanTelegramIds as a restart-applied, non-writable list of numeric Telegram ids", () => {
    expect(findConfigKey("approvals.humanTelegramIds")).toMatchObject({ apply: "restart", writable: false })
    expect(findConfigKey("approvals.humanTelegramIds")?.secret).toBeUndefined()
    expect(validateConfigKeyType("approvals.humanTelegramIds", ["4242", "123456789"]).ok).toBe(true)
    expect(validateConfigKeyType("approvals.humanTelegramIds", []).ok).toBe(true)
    for (const bad of [["@jeremy"], ["12a"], [" 12"], ["-12"], [""], [12], "4242"]) {
      expect(validateConfigKeyType("approvals.humanTelegramIds", bad).ok, JSON.stringify(bad)).toBe(false)
    }
    expect(validateConfigKeyValue("approvals.humanTelegramIds", ["4242"]).ok).toBe(false)
    expect(validateConfig({ approvals: { humanTelegramIds: ["4242"] } }).ok).toBe(true)
    expect(validateConfig({ approvals: { humanTelegramIds: ["nope"] } }).ok).toBe(false)
  })

  it("registers sessions.artifactAllowedDirs as a restart-applied, non-writable list of non-empty dirs", () => {
    const entry = findConfigKey("sessions.artifactAllowedDirs")
    expect(entry).toMatchObject({ apply: "restart", writable: false, default: [] })
    expect(entry?.secret).toBeUndefined()
    expect(validateConfigKeyType("sessions.artifactAllowedDirs", ["/tmp/allowed"]).ok).toBe(true)
    expect(validateConfigKeyType("sessions.artifactAllowedDirs", [""]).ok).toBe(false)
    expect(validateConfigKeyValue("sessions.artifactAllowedDirs", ["/tmp/allowed"]).ok).toBe(false)
    expect(validateConfig({ sessions: { artifactAllowedDirs: [""] } }).ok).toBe(false)
  })

  it("registers approvals.defaultTtlMs as a restart-applied, owner-only lifetime (0 = off, default 7 days)", () => {
    expect(findConfigKey("approvals.defaultTtlMs")).toMatchObject({ apply: "restart", writable: false, default: DEFAULT_APPROVAL_TTL_MS })
    expect(DEFAULT_APPROVAL_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000)
    for (const ok of [0, 60000, 604800000]) {
      expect(validateConfigKeyType("approvals.defaultTtlMs", ok).ok, String(ok)).toBe(true)
    }
    for (const bad of [-1, 1.5, "7d", null]) {
      expect(validateConfigKeyType("approvals.defaultTtlMs", bad).ok, JSON.stringify(bad)).toBe(false)
    }
    expect(validateConfig({ approvals: { defaultTtlMs: 0 } }).ok).toBe(true)
    expect(validateConfig({ approvals: { defaultTtlMs: -5 } }).ok).toBe(false)
  })

  it("registers reach.tells.principal as a string key and rejects other shapes", () => {
    expect(findConfigKey("reach.tells.principal")).toMatchObject({ path: "reach.tells.principal", writable: false })
    expect(agentprotoConfigSchema.safeParse({ reach: { tells: { principal: "label:main" } } }).success).toBe(true)
    for (const bad of [123, "", null]) {
      expect(agentprotoConfigSchema.safeParse({ reach: { tells: { principal: bad } } }).success, JSON.stringify(bad)).toBe(false)
    }
  })

  it("registers reach.routes.* as a restart-applied, non-writable route whose webhook secret is redacted", () => {
    const entry = findConfigKey("reach.routes.owner")
    expect(entry).toMatchObject({ path: "reach.routes.*", apply: "restart", writable: false, secretFields: ["secret", "accessToken"] })
    const secret = "whsec_" + Buffer.alloc(32, 1).toString("base64")
    const ok = [
      { id: "orchestrator", kind: "webhook", url: "https://p.invalid/api/reach", secret, timeoutMs: 5000 },
      { id: "floor", kind: "telegram", alias: "default" },
    ]
    expect(entry!.schema.safeParse(ok).success).toBe(true)
    expect(agentprotoConfigSchema.safeParse({ reach: { routes: { owner: ok } } }).success).toBe(true)
    for (const bad of [
      [{ id: "x", kind: "webhook", url: "ftp://p.invalid", secret }],
      [{ id: "x", kind: "webhook", url: "https://p.invalid", secret: "plain" }],
      [{ id: "x", kind: "pigeon" }],
      [{ kind: "telegram" }],
    ]) {
      expect(entry!.schema.safeParse(bad).success).toBe(false)
    }
    expect(redactConfigValue("reach.routes.owner", ok)).toEqual([
      { id: "orchestrator", kind: "webhook", url: "https://p.invalid/api/reach", secret: { set: true }, timeoutMs: 5000 },
      { id: "floor", kind: "telegram", alias: "default" },
    ])
  })

  it("accepts a chat-sdk whatsapp entry in reach.routes.* and redacts its accessToken", () => {
    const entry = findConfigKey("reach.routes.owner")!
    const wa = {
      id: "wa",
      kind: "chat-sdk",
      platform: "whatsapp",
      to: "33600000000",
      whatsapp: { phoneNumberId: "100000000000001", accessToken: "FAKE-TOKEN" },
    }
    expect(entry.schema.safeParse([wa, { id: "floor", kind: "telegram" }]).success).toBe(true)
    expect(entry.schema.safeParse([{ ...wa, timeoutMs: 10000 }]).success).toBe(true)
    for (const bad of [
      { ...wa, platform: "slack" },
      { ...wa, to: "+33600000000" },
      { ...wa, to: undefined },
      { ...wa, whatsapp: { phoneNumberId: "100000000000001" } },
      { ...wa, whatsapp: { phoneNumberId: "100000000000001", accessToken: "" } },
      { ...wa, timeoutMs: 0 },
    ]) {
      expect(entry.schema.safeParse([bad]).success).toBe(false)
    }
    expect(redactConfigValue("reach.routes.owner", [wa])).toEqual([
      { ...wa, whatsapp: { phoneNumberId: "100000000000001", accessToken: { set: true } } },
    ])
  })

  it("accepts daemon.frameAncestors as a list or one string and refuses other types", () => {
    expect(validateConfigKeyType("daemon.frameAncestors", ["https://web.telegram.org"]).ok).toBe(true)
    expect(validateConfigKeyType("daemon.frameAncestors", "https://web.telegram.org").ok).toBe(true)
    expect(validateConfigKeyType("daemon.frameAncestors", 42).ok).toBe(false)
    expect(validateConfigKeyType("daemon.frameAncestors", [1]).ok).toBe(false)
  })

  it("marks acpAgents.*.env and terminalPresets.*.env secret (for redaction) AND not writable", () => {
    // Decision: no secret writes from the app in v1 — these hold env vars
    // that may carry credentials, so they're locked out like any other
    // secret field, not just flagged for redaction.
    expect(findConfigKey("acpAgents.x.env")).toMatchObject({ secret: true, writable: false })
    expect(findConfigKey("terminalPresets.x.env")).toMatchObject({ secret: true, writable: false })
    expect(findConfigKey("daemon.env")).toMatchObject({ secret: true, writable: false })
    expect(redactConfigValue("daemon.env", { A: "value" })).toEqual({ A: { set: true } })
  })

  it("marks every acpAgents.*.* and terminalPresets.*.* entry not writable", () => {
    // These name a binary/argv/env that runs on the host, the same
    // reasoning that keeps adapter_install off the app surface. The write
    // path in v1 is `agentproto acp add/rm` or a hand edit, never a future
    // config_set — and the CLI is exempt from `writable` entirely, so this
    // only locks out the future MCP/app surface.
    const acpAndPresetEntries = CONFIG_KEYS.filter(
      e => e.path.startsWith("acpAgents.*.") || e.path.startsWith("terminalPresets.*."),
    )
    expect(acpAndPresetEntries.length).toBeGreaterThan(0)
    for (const entry of acpAndPresetEntries) {
      expect(entry.writable, `${entry.path} should not be writable`).toBe(false)
    }
  })
})

describe("validateConfigKeyType — type only, no writability check", () => {
  it("accepts a valid value for a known key", () => {
    expect(validateConfigKeyType("daemon.idleReapAfterMs", 5000)).toEqual({ ok: true })
  })

  it("rejects a badly-typed value for a known key", () => {
    const result = validateConfigKeyType("daemon.idleReapAfterMs", "soon")
    expect(result.ok).toBe(false)
    expect(result.error).toBeTruthy()
  })

  it("accepts a well-typed value for a non-writable (lockout) key — the CLI's use case", () => {
    expect(validateConfigKeyType("daemon.port", 4000)).toEqual({ ok: true })
  })

  it("accepts a well-typed value for a non-writable (secret) key — the CLI's use case", () => {
    expect(validateConfigKeyType("daemon.authToken", "sk-whatever")).toEqual({ ok: true })
  })

  it("still rejects a badly-typed value for a non-writable key", () => {
    const result = validateConfigKeyType("daemon.port", "not-a-number")
    expect(result.ok).toBe(false)
  })

  it("accepts any value for an unregistered key", () => {
    expect(validateConfigKeyType("someBrandNewKey", { anything: true })).toEqual({ ok: true })
  })
})

describe("validateConfigKeyValue — type AND writability (the future MCP/app surface)", () => {
  it("accepts a valid value for a known writable key", () => {
    expect(validateConfigKeyValue("daemon.idleReapAfterMs", 5000)).toEqual({ ok: true })
  })

  it("rejects a badly-typed value for a known key", () => {
    const result = validateConfigKeyValue("daemon.idleReapAfterMs", "soon")
    expect(result.ok).toBe(false)
    expect(result.error).toBeTruthy()
  })

  it("rejects a write to a non-writable (lockout) key", () => {
    const result = validateConfigKeyValue("daemon.port", 4000)
    expect(result.ok).toBe(false)
  })

  it("rejects a write to a non-writable (secret) key", () => {
    const result = validateConfigKeyValue("daemon.authToken", "sk-whatever")
    expect(result.ok).toBe(false)
  })

  it("accepts any value for an unregistered key", () => {
    expect(validateConfigKeyValue("someBrandNewKey", { anything: true })).toEqual({ ok: true })
  })
})

describe("redactConfigValue", () => {
  it("passes through a non-secret value unchanged", () => {
    expect(redactConfigValue("daemon.port", 18790)).toBe(18790)
  })

  it("redacts a set string secret to { set: true }", () => {
    expect(redactConfigValue("daemon.authToken", "sk-ant-something")).toEqual({ set: true })
  })

  it("redacts an absent secret to { set: false }", () => {
    expect(redactConfigValue("daemon.authToken", undefined)).toEqual({ set: false })
  })

  it("redacts each value in a secret env map independently", () => {
    expect(redactConfigValue("acpAgents.x.env", { A: "value", B: "" })).toEqual({
      A: { set: true },
      B: { set: false },
    })
  })
})

describe("contextSettings config keys (AIP-46 name of contextContinuity)", () => {
  it("registers defaults.contextSettings and the adapter key hot and writable", () => {
    for (const path of [
      "defaults.contextSettings",
      "defaults.adapters.claude-code.contextSettings",
    ]) {
      expect(findConfigKey(path), path).toMatchObject({ apply: "hot", writable: true })
    }
  })

  it("accepts the new block at both levels in the whole-config schema", () => {
    const result = agentprotoConfigSchema.safeParse({
      defaults: {
        contextSettings: { mode: "auto", hardStopAtPct: 95 },
        adapters: { hermes: { contextSettings: { compactAtPct: 65 } } },
      },
    })
    expect(result.success).toBe(true)
  })

  it("accepts a valid block through validateConfigKeyValue", () => {
    expect(validateConfigKeyValue("defaults.contextSettings", { mode: "ask" })).toEqual({ ok: true })
    expect(
      validateConfigKeyValue("defaults.adapters.hermes.contextSettings", { warnAtPct: 50 }),
    ).toEqual({ ok: true })
  })
})

describe("drift: every schema leaf is classified", () => {
  it("has no unclassified config paths", () => {
    expect(findUnclassifiedConfigPaths()).toEqual([])
  })

  it("every CONFIG_KEYS entry's schema is a real zod schema", () => {
    for (const entry of CONFIG_KEYS) {
      expect(typeof entry.schema.safeParse).toBe("function")
    }
  })
})

describe("user-facing metadata never uses an em dash", () => {
  it("CONFIG_KEYS label/help strings have no em dash", () => {
    for (const entry of CONFIG_KEYS) {
      expect(entry.label, `${entry.path} label`).not.toContain("—")
      expect(entry.help, `${entry.path} help`).not.toContain("—")
    }
  })

  it("CONFIG_KEYS_NOT_EXPOSED reason strings have no em dash", () => {
    for (const entry of CONFIG_KEYS_NOT_EXPOSED) {
      expect(entry.reason, `${entry.path} reason`).not.toContain("—")
    }
  })
})

describe("worktrees.provision* keys", () => {
  it("registers the three provisioning knobs as hot, writable defaults", () => {
    for (const path of [
      "worktrees.provisionConcurrency",
      "worktrees.provisionConcurrencyByRepo",
      "worktrees.provisionLoadFactor",
    ]) {
      const entry = findConfigKey(path)
      expect(entry, path).toBeDefined()
      expect(entry).toMatchObject({ apply: "hot", writable: true })
    }
    expect(findConfigKey("worktrees.provisionConcurrency")).toMatchObject({
      env: "AGENTPROTO_WORKTREES_PROVISION_CONCURRENCY",
      default: 2,
    })
  })

  it("accepts 0 (unlimited) and positive caps, rejects negatives, fractions and strings", () => {
    expect(validateConfigKeyValue("worktrees.provisionConcurrency", 0)).toEqual({ ok: true })
    expect(validateConfigKeyValue("worktrees.provisionConcurrency", 4)).toEqual({ ok: true })
    for (const bad of [-1, 1.5, "2"]) {
      expect(validateConfigKeyValue("worktrees.provisionConcurrency", bad).ok, String(bad)).toBe(false)
    }
  })

  it("validates the per-repo map and the load factor", () => {
    expect(validateConfigKeyValue("worktrees.provisionConcurrencyByRepo", { "~/code/x": 1 })).toEqual({ ok: true })
    expect(validateConfigKeyValue("worktrees.provisionConcurrencyByRepo", { x: -1 }).ok).toBe(false)
    expect(validateConfigKeyValue("worktrees.provisionLoadFactor", 2)).toEqual({ ok: true })
    expect(validateConfigKeyValue("worktrees.provisionLoadFactor", -0.5).ok).toBe(false)
  })

  it("a config carrying the new fields validates with no issues", () => {
    const r = validateConfig({ worktrees: { provisionConcurrency: 3, provisionConcurrencyByRepo: { a: 1 } } })
    expect(r.issues).toEqual([])
  })
})

describe("defaults.apps.exposedTools key", () => {
  it("is a hot, writable switch defaulting to read, accepting off, read and all only", () => {
    expect(findConfigKey("defaults.apps.exposedTools")).toMatchObject({ apply: "hot", writable: true, default: "read" })
    for (const v of ["off", "read", "all"]) {
      expect(validateConfigKeyValue("defaults.apps.exposedTools", v)).toEqual({ ok: true })
    }
    expect(validateConfigKeyValue("defaults.apps.exposedTools", "write").ok).toBe(false)
    expect(validateConfig({ defaults: { apps: { exposedTools: "maybe" } } }).ok).toBe(false)
    expect(validateConfig({ defaults: { apps: { exposedTools: "all" } } }).ok).toBe(true)
  })
})

describe("defaults.spawn.defaultAgent keys", () => {
  it("registers root and nested with today's built-in defaults", () => {
    expect(findConfigKey("defaults.spawn.defaultAgent.root")).toMatchObject({
      apply: "hot",
      writable: true,
      default: "supervisor",
    })
    expect(findConfigKey("defaults.spawn.defaultAgent.nested")).toMatchObject({
      apply: "hot",
      writable: true,
      default: "executor",
    })
  })
})

describe("defaults.spawn.profileGate and sharedProfiles keys", () => {
  it("profileGate is hot, writable and defaults to observe", () => {
    expect(findConfigKey("defaults.spawn.profileGate")).toMatchObject({
      apply: "hot",
      writable: true,
      default: "observe",
    })
  })

  it("profileGate accepts off, observe and enforce but rejects an unknown mode", () => {
    for (const mode of ["off", "observe", "enforce"] as const) {
      expect(validateConfigKeyValue("defaults.spawn.profileGate", mode)).toEqual({ ok: true })
    }
    expect(validateConfigKeyValue("defaults.spawn.profileGate", "block").ok).toBe(false)
  })

  it("sharedProfiles is hot, writable and defaults to []", () => {
    expect(findConfigKey("defaults.spawn.sharedProfiles")).toMatchObject({
      apply: "hot",
      writable: true,
      default: [],
    })
  })

  it("sharedProfiles accepts an array of strings and rejects a non-array", () => {
    expect(validateConfigKeyValue("defaults.spawn.sharedProfiles", ["p-one", "p-two"])).toEqual({
      ok: true,
    })
    expect(validateConfigKeyValue("defaults.spawn.sharedProfiles", "p-one").ok).toBe(false)
  })

  it("accepts both keys inside a full config and rejects an unknown value", () => {
    expect(
      validateConfig({
        defaults: {
          spawn: { profileGate: "enforce", sharedProfiles: ["p-shared"] },
        },
      }).issues,
    ).toEqual([])
    expect(
      validateConfig({ defaults: { spawn: { profileGate: "block" } } }).issues.length,
    ).toBeGreaterThan(0)
    expect(
      validateConfig({ defaults: { spawn: { sharedProfiles: "p-shared" } } }).issues.length,
    ).toBeGreaterThan(0)
  })
})

describe("defaults.spawn.stdioMountGate key", () => {
  it("is hot, writable and defaults to observe", () => {
    expect(findConfigKey("defaults.spawn.stdioMountGate")).toMatchObject({
      apply: "hot",
      writable: true,
      default: "observe",
    })
  })

  it("accepts off, observe and enforce but rejects an unknown mode", () => {
    for (const mode of ["off", "observe", "enforce"] as const) {
      expect(validateConfigKeyValue("defaults.spawn.stdioMountGate", mode)).toEqual({ ok: true })
    }
    expect(validateConfigKeyValue("defaults.spawn.stdioMountGate", "block").ok).toBe(false)
  })

  it("accepts the key inside a full config and rejects an unknown value", () => {
    expect(
      validateConfig({ defaults: { spawn: { stdioMountGate: "enforce" } } }).issues,
    ).toEqual([])
    expect(
      validateConfig({ defaults: { spawn: { stdioMountGate: "block" } } }).issues.length,
    ).toBeGreaterThan(0)
  })
})

describe("defaults.spawn.delegationGate key", () => {
  it("is hot, writable and defaults to observe", () => {
    expect(findConfigKey("defaults.spawn.delegationGate")).toMatchObject({
      apply: "hot",
      writable: true,
      default: "observe",
    })
  })

  it("accepts off, observe and enforce but rejects an unknown mode", () => {
    for (const mode of ["off", "observe", "enforce"] as const) {
      expect(validateConfigKeyValue("defaults.spawn.delegationGate", mode)).toEqual({ ok: true })
    }
    expect(validateConfigKeyValue("defaults.spawn.delegationGate", "block").ok).toBe(false)
  })

  it("accepts the key inside a full config and rejects an unknown value", () => {
    expect(
      validateConfig({ defaults: { spawn: { delegationGate: "enforce" } } }).issues,
    ).toEqual([])
    expect(
      validateConfig({ defaults: { spawn: { delegationGate: "block" } } }).issues.length,
    ).toBeGreaterThan(0)
  })
})

describe("defaults.spawn.bundleValidation key", () => {
  it("is hot, writable and defaults to warn", () => {
    expect(findConfigKey("defaults.spawn.bundleValidation")).toMatchObject({
      apply: "hot",
      writable: true,
      default: "warn",
    })
  })

  it("accepts warn and strict but rejects an unknown mode", () => {
    for (const mode of ["warn", "strict"] as const) {
      expect(validateConfigKeyValue("defaults.spawn.bundleValidation", mode)).toEqual({ ok: true })
    }
    expect(validateConfigKeyValue("defaults.spawn.bundleValidation", "block").ok).toBe(false)
  })

  it("accepts the key inside a full config and rejects an unknown value", () => {
    expect(
      validateConfig({ defaults: { spawn: { bundleValidation: "strict" } } }).issues,
    ).toEqual([])
    expect(
      validateConfig({ defaults: { spawn: { bundleValidation: "block" } } }).issues.length,
    ).toBeGreaterThan(0)
  })
})

describe("defaults.identity.requireProof key", () => {
  it("is hot, writable and defaults to an empty list", () => {
    expect(findConfigKey("defaults.identity.requireProof")).toMatchObject({
      apply: "hot",
      writable: true,
      default: [],
    })
  })

  it("accepts session:spawn and rejects an unknown action or a non-array", () => {
    expect(validateConfigKeyValue("defaults.identity.requireProof", ["session:spawn"])).toEqual({
      ok: true,
    })
    expect(validateConfigKeyValue("defaults.identity.requireProof", [])).toEqual({ ok: true })
    expect(validateConfigKeyValue("defaults.identity.requireProof", ["session:control"]).ok).toBe(false)
    expect(validateConfigKeyValue("defaults.identity.requireProof", "session:spawn").ok).toBe(false)
  })

  it("accepts the key inside a full config and rejects an unknown action", () => {
    expect(
      validateConfig({ defaults: { identity: { requireProof: ["session:spawn"] } } }).issues,
    ).toEqual([])
    expect(
      validateConfig({ defaults: { identity: { requireProof: ["session:control"] } } }).issues.length,
    ).toBeGreaterThan(0)
  })
})

describe("defaults.messaging.grants key", () => {
  const valid = {
    principal: "session-label://orchestrator-brain-persistent",
    effect: "allow" as const,
    actions: [{ action: "session:message", scope: "workspace:acme" }],
    ttl_seconds: 3600,
    granted_at: "2026-11-01T00:00:00Z",
    revoked: false,
  }

  it("is hot and writable, and defaults to an empty list", () => {
    expect(findConfigKey("defaults.messaging.grants")).toMatchObject({
      apply: "hot",
      writable: true,
      default: [],
    })
  })

  it("accepts a valid grant in a key value and in a full config", () => {
    expect(validateConfigKeyValue("defaults.messaging.grants", [valid])).toEqual({ ok: true })
    expect(validateConfigKeyValue("defaults.messaging.grants", [])).toEqual({ ok: true })
    expect(
      validateConfigKeyValue("defaults.messaging.grants", [
        { principal: "*", actions: [{ action: "session:prompt", scope: "target" }] },
        { principal: "*", actions: [{ action: "session:control", scope: "workspace:acme" }] },
      ]),
    ).toEqual({ ok: true })
    expect(
      validateConfig({ defaults: { messaging: { grants: [valid] } } }).issues,
    ).toEqual([])
  })

  it("rejects a non-array, an empty actions list, another action, an object principal and conditions", () => {
    expect(validateConfigKeyValue("defaults.messaging.grants", valid).ok).toBe(false)
    expect(
      validateConfigKeyValue("defaults.messaging.grants", [{ principal: "*", actions: [] }]).ok,
    ).toBe(false)
    const got = validateConfigKeyValue("defaults.messaging.grants", [
      { principal: "*", actions: [{ action: "session:spawn" }] },
    ])
    expect(got.ok).toBe(false)
    expect(got.error).toContain(
      "only session:message, session:prompt and session:control grants with a string principal are honored here",
    )
    expect(
      validateConfigKeyValue("defaults.messaging.grants", [
        { principal: { ref: "operator://ops" }, actions: [{ action: "session:message" }] },
      ]).ok,
    ).toBe(false)
    const conditions = validateConfigKeyValue("defaults.messaging.grants", [
      { principal: "*", actions: [{ action: "session:message" }], conditions: [{ kind: "mfa-recent" }] },
    ])
    expect(conditions.ok).toBe(false)
    expect(conditions.error).toContain(
      "only session:message, session:prompt and session:control grants with a string principal are honored here",
    )
  })
})

describe("delivery.apply.types key", () => {
  it("is hot, writable and defaults to no applied types", () => {
    expect(findConfigKey("delivery.apply.types")).toMatchObject({
      apply: "hot",
      writable: true,
      default: {},
    })
  })

  it("accepts type globs mapped to booleans", () => {
    expect(
      validateConfigKeyValue("delivery.apply.types", { "session.*": true, "session.exited": false }),
    ).toEqual({ ok: true })
    expect(validateConfigKeyValue("delivery.apply.types", {})).toEqual({ ok: true })
  })

  it("rejects a non-record and a non-boolean entry", () => {
    expect(validateConfigKeyValue("delivery.apply.types", ["session.*"]).ok).toBe(false)
    expect(validateConfigKeyValue("delivery.apply.types", { "session.*": "yes" }).ok).toBe(false)
  })

  it("accepts the key inside a full config and rejects a non-boolean", () => {
    expect(
      validateConfig({ delivery: { apply: { types: { "session.*": true } } } }).issues,
    ).toEqual([])
    expect(
      validateConfig({ delivery: { apply: { types: { "session.*": "yes" } } } }).issues.length,
    ).toBeGreaterThan(0)
  })
})
