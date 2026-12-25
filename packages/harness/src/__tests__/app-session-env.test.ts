/** What an app's session gets of the daemon's environment. */
import { describe, expect, it } from "vitest"
import { appSessionEnv } from "../app-session-env.js"
import type { AgentCliDefinition } from "../types.js"

const define = (over: object): AgentCliDefinition => ({ id: "stand-in", ...over }) as unknown as AgentCliDefinition
const daemon = {
  PATH: "/bin", HOME: "/home/u", SSH_AUTH_SOCK: "/sock", NPM_TOKEN: "k", GITHUB_TOKEN: "k",
  ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: "http://gateway", OPENAI_API_KEY: "k", CODEX_API_KEY: "k", OPENROUTER_API_KEY: "k",
  CODEX_HOME: "/codex", ACME_TIMEOUT_MS: "1",
}
const codex = define({ provider: "openai", auth: { state: { env: ["OPENAI_API_KEY", "CODEX_API_KEY"] } }, stateHome: { env: "CODEX_HOME", defaultDir: ".codex" } })
const several = define({
  models: { default: "anthropic/m", env: { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" } },
  auth: { state: { env: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"] } },
})
const names = (definition: AgentCliDefinition, input: { model?: string; accountChosen?: boolean } = {}): string[] =>
  Object.keys(appSessionEnv(definition, { env: daemon, model: input.model, accountChosen: input.accountChosen ?? false }))
    .filter(n => n !== "PATH" && n !== "HOME").sort()

describe("the daemon's variables an app's session keeps", () => {
  it("holds the key of the CLI's own provider, and no other one", () => {
    expect(names(codex)).toEqual(["CODEX_API_KEY", "CODEX_HOME", "OPENAI_API_KEY"])
  })

  it("holds no key when the launch names an account, a subscription included", () => {
    expect(names(codex, { accountChosen: true })).toEqual(["CODEX_HOME"])
  })

  it("follows the model when the CLI has several providers, with the address the key is for", () => {
    expect(names(several, { model: "openai/m" })).toEqual(["OPENAI_API_KEY"])
    expect(names(several)).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"])
    // A model that names no provider: the one of the CLI's default model.
    expect(names(several, { model: "m" })).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"])
    expect(names(several, { model: "local/m" })).toEqual([])
  })

  it("asks the CLI's own menu who serves a model, before reading its name", () => {
    const router = define({
      provider: "router", models: { default: "maker/a@router", env: { router: "OPENROUTER_API_KEY", openai: "OPENAI_API_KEY" }, allowed: [{ id: "maker/a@router", provider: "router" }, { id: "alias/b", provider: "openai" }] },
    })
    for (const model of ["maker/a", "maker/a@router", "maker/not-listed", undefined]) expect(names(router, { ...(model ? { model } : {}) })).toEqual(["OPENROUTER_API_KEY"])
    for (const model of ["alias/b", "openai:c", "openai/c"]) expect(names(router, { model })).toEqual(["OPENAI_API_KEY"])
  })

  it("does not keep a variable named like an object's own method", () => {
    expect(Object.keys(appSessionEnv(several, { env: { constructor: "x", toString: "x" } as never, model: undefined, accountChosen: true }))).toEqual([])
  })

  it("holds the settings the CLI declares, and no key for a CLI whose provider is unknown", () => {
    expect(names(define({ appSessionEnv: ["ACME_TIMEOUT_MS"], auth: { state: { env: ["GITHUB_TOKEN"] } } }))).toEqual(["ACME_TIMEOUT_MS"])
  })
})
