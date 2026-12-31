import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  countUnneededKeys,
  filterAgentEnv,
  looksLikeSecretName,
  resolveAgentEnvFilterMode,
  routeKeyNames,
} from "../agent-env-filter.js"
import type { AgentCliDefinition } from "../types.js"

const ambient = {
  PATH: "/usr/bin",
  HOME: "/home/x",
  LANG: "en_US.UTF-8",
  SSH_AUTH_SOCK: "/tmp/agent.sock",
  OPENAI_API_KEY: "sk-openai",
  ANTHROPIC_API_KEY: "sk-anthropic",
  NPM_TOKEN: "npm-token",
  E2B_API_KEY: "e2b",
}

const codex = { id: "codex", provider: "openai", models: { env: { openai: "OPENAI_API_KEY" } }, auth: { state: { env: ["OPENAI_API_KEY"] } } } as unknown as AgentCliDefinition

describe("agent env filter", () => {
  it("recognises secret-looking names and leaves ordinary ones", () => {
    expect(["OPENAI_API_KEY", "NPM_TOKEN", "AWS_SECRET_ACCESS_KEY", "DB_PASSWORD"].every(looksLikeSecretName)).toBe(true)
    expect(["PATH", "HOME", "SSH_AUTH_SOCK", "AGENTPROTO_SESSION_TOKEN", "GOOGLE_APPLICATION_CREDENTIALS"].some(looksLikeSecretName)).toBe(false)
  })

  it("keeps the key of the route and removes foreign keys", () => {
    const keep = routeKeyNames(codex, { model: undefined })
    const out = filterAgentEnv(ambient, { mode: "on", keep })
    expect(out.env.OPENAI_API_KEY).toBe("sk-openai")
    expect(out.env.PATH).toBe("/usr/bin")
    expect(out.env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(out.env.NPM_TOKEN).toBeUndefined()
    expect(out.flagged).toEqual(["ANTHROPIC_API_KEY", "E2B_API_KEY", "NPM_TOKEN"])
  })

  it("lets a declared secret through: the filter only sees the ambient env", () => {
    const filtered = filterAgentEnv(ambient, { mode: "on", keep: [] }).env
    const launched: Record<string, string | undefined> = { ...filtered, NPM_TOKEN: "declared" }
    expect(launched.NPM_TOKEN).toBe("declared")
    expect(launched.E2B_API_KEY).toBeUndefined()
  })

  it("observe reports the names but removes nothing", () => {
    const out = filterAgentEnv(ambient, { mode: "observe", keep: ["OPENAI_API_KEY"] })
    expect(out.env).toEqual(ambient)
    expect(out.flagged).toEqual(["ANTHROPIC_API_KEY", "E2B_API_KEY", "NPM_TOKEN"])
    expect(JSON.stringify(out.flagged)).not.toContain("sk-")
  })

  it("off does nothing", () => {
    const out = filterAgentEnv(ambient, { mode: "off" })
    expect(out.env).toEqual(ambient)
    expect(out.flagged).toEqual([])
  })

  it("counts the unneeded keys by name", () => {
    expect(countUnneededKeys(ambient).count).toBe(4)
  })
})

describe("mode resolution", () => {
  const home = () => mkdtempSync(join(tmpdir(), "env-filter-"))

  it("is on for a fresh home and remembers it", () => {
    const h = home()
    expect(resolveAgentEnvFilterMode({ AGENTPROTO_HOME: h })).toBe("on")
    expect(JSON.parse(readFileSync(join(h, "agent-env-filter.json"), "utf8")).mode).toBe("on")
  })

  it("is observe for a home with older state", () => {
    const h = home()
    const old = join(h, "sessions.json")
    writeFileSync(old, "{}")
    const past = new Date(Date.now() - 3 * 24 * 3600 * 1000)
    utimesSync(old, past, past)
    expect(resolveAgentEnvFilterMode({ AGENTPROTO_HOME: h })).toBe("observe")
  })

  it("the env var wins and a saved mode is kept", () => {
    const h = home()
    expect(resolveAgentEnvFilterMode({ AGENTPROTO_HOME: h, AGENTPROTO_AGENT_ENV_FILTER: "off" })).toBe("off")
    writeFileSync(join(h, "agent-env-filter.json"), JSON.stringify({ mode: "observe" }))
    expect(resolveAgentEnvFilterMode({ AGENTPROTO_HOME: h })).toBe("observe")
  })
})

describe("multi-provider route", () => {
  const hermes = {
    id: "hermes",
    models: { env: { openrouter: "OPENROUTER_API_KEY", openai: "OPENAI_API_KEY", huggingface: "HF_TOKEN" }, default: "openai/gpt-x" },
    auth: { state: { env: ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "HF_TOKEN"] } },
  } as unknown as AgentCliDefinition

  it("keeps the route's key only, not the CLI's whole key list", () => {
    const keep = routeKeyNames(hermes, { model: "openai/gpt-x" })
    expect(keep).toContain("OPENAI_API_KEY")
    expect(keep).not.toContain("OPENROUTER_API_KEY")
    expect(keep).not.toContain("HF_TOKEN")
  })

  it("ignores a subscription bearer scoped to another provider", () => {
    const pi = {
      id: "pi",
      models: { env: { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" }, default: "openai/gpt-x" },
      authSubscription: { setEnv: "ANTHROPIC_OAUTH_TOKEN", provider: "anthropic" },
    } as unknown as AgentCliDefinition
    expect(routeKeyNames(pi, { model: "openai/gpt-x" })).not.toContain("ANTHROPIC_OAUTH_TOKEN")
    expect(routeKeyNames(pi, { model: "anthropic/claude-x" })).toContain("ANTHROPIC_OAUTH_TOKEN")
  })

  it("flags connection-string variables", () => {
    expect(looksLikeSecretName("DATABASE_URL")).toBe(true)
    expect(looksLikeSecretName("OPENAI_BASE_URL")).toBe(false)
  })

  it("resolves a mode without writing when asked not to persist", () => {
    const h = mkdtempSync(join(tmpdir(), "env-filter-ro-"))
    expect(resolveAgentEnvFilterMode({ AGENTPROTO_HOME: h }, Date.now(), { persist: false })).toBe("on")
    expect(existsSync(join(h, "agent-env-filter.json"))).toBe(false)
  })
})
