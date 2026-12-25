/** For every adapter of this repository and every model of its menu: the one key of the daemon an app's session keeps is the key of the provider the menu names. */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { AgentCliDefinition } from "@agentproto/harness"
import { appSessionEnv } from "../../../harness/src/app-session-env.js"

const root = fileURLToPath(new URL("../../../../adapters", import.meta.url))
// `mastra-agent` depends on this package, so it cannot be loaded from here.
const withMenu = readdirSync(root).filter(name => {
  if (name === "mastra-agent") return false
  const file = join(root, name, "src/index.ts")
  return existsSync(file) && /\ballowed:/.test(readFileSync(file, "utf8"))
})

const definitionOf = async (name: string): Promise<AgentCliDefinition> => {
  const exported = Object.values((await import(join(root, name, "src/index.ts"))) as Record<string, unknown>)
  const found = exported.find(v => typeof v === "object" && v !== null && "models" in v && "bin" in v)
  if (!found) throw new Error(`no manifest exported by ${name}`)
  return found as AgentCliDefinition
}

describe("the key an app's session keeps", () => {
  it.each(withMenu)("%s", async name => {
    const definition = await definitionOf(name)
    const keyOf = definition.models?.env ?? {}
    const every = [...new Set([...Object.values(keyOf), ...(definition.auth?.state?.env ?? [])])].filter(k => /KEY|TOKEN/.test(k))
    const env = Object.fromEntries(every.map(k => [k, "not-a-key"]))
    const kept = (model: string) => Object.keys(appSessionEnv(definition, { env, model, accountChosen: false }))
    const entries = (definition.models?.allowed ?? []).flatMap(m => (typeof m === "string" || !m.provider ? [] : [{ id: m.id, provider: m.provider }]))
    const ids = new Set(entries.map(m => m.id))
    const wrong: unknown[] = []
    for (const { id, provider } of entries) {
      const own = Object.hasOwn(keyOf, provider) ? keyOf[provider]! : undefined
      const bare = id.replace(/@[^@/]+$/, "")
      // Without its route an id may be another entry's: there the launch says which key it is.
      for (const model of ids.has(bare) ? [id] : [id, bare]) {
        const got = kept(model)
        const allowed = provider === definition.provider && Object.keys(keyOf).length <= 1 ? every : own ? [own, ...(provider === definition.provider ? [keyOf[definition.id]] : [])] : []
        if ((own !== undefined && !got.includes(own)) || got.some(k => !allowed.includes(k))) wrong.push({ model, provider, got })
      }
    }
    expect(wrong.slice(0, 5)).toEqual([])
  })

  it("keeps both names Codex reads its key under", async () => {
    const env = { OPENAI_API_KEY: "k", CODEX_API_KEY: "k", OPENROUTER_API_KEY: "k" }
    expect(Object.keys(appSessionEnv(await definitionOf("codex"), { env, model: undefined, accountChosen: false })).sort()).toEqual(["CODEX_API_KEY", "OPENAI_API_KEY"])
  })

  it("covers the adapters that serve several providers", () => {
    expect(withMenu).toEqual(expect.arrayContaining(["claude-code", "hermes", "opencode", "pi"]))
  })
})
