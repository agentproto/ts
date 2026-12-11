import { describe, it, expect } from "vitest"
import { composeSpawn } from "@agentproto/harness"
import { MASTRACODE_DEFAULT_MODEL, mastracode } from "../index.js"

describe("mastracode adapter manifest", () => {
  it("uses the CLI's real --output jsonl flag, not the nonexistent stream-json format", () => {
    expect(mastracode.print?.output_format).toEqual(["--output", "jsonl"])
  })

  it("declares resumable: true — `--thread <id>` genuinely rehydrates a prior thread", () => {
    expect(mastracode.capabilities?.resumable).toBe(true)
  })

  it("advertises native-resume as a supported continuation strategy", () => {
    expect(mastracode.continuation?.supported).toContain("native-resume")
  })

  it("keeps the --thread resume flag wired for the print arm", () => {
    expect(mastracode.print?.resume).toEqual({ flag: "--thread", kind: "value" })
  })

  it("declares both the anthropic- and openai-scoped external subscriptions (mastracode's own Claude Pro/Max + ChatGPT logins)", () => {
    // External: the runtime injects no bearer (an agentproto-held OAT/access
    // token on mastracode's x-api-key channel is rejected upstream) — it
    // verifies the CLI's own /login (auth.json `anthropic`/`openai-codex`
    // oauth entries) is present per provider and scrubs api-key vars so a
    // leftover key can't override it.
    expect(mastracode.authSubscription).toEqual([
      { external: true, provider: "anthropic" },
      { external: true, provider: "openai" },
    ])
  })

  it("runs the declared default model when the caller picks none, not mastracode's own OpenAI default", () => {
    expect(MASTRACODE_DEFAULT_MODEL).toMatch(/^anthropic\//)
    expect(mastracode.models?.default).toBe(MASTRACODE_DEFAULT_MODEL)
    const lastModel = (argv: string[]) => argv[argv.lastIndexOf("--model") + 1]
    expect(lastModel(composeSpawn(mastracode).binArgs)).toBe(MASTRACODE_DEFAULT_MODEL)
    expect(lastModel(composeSpawn(mastracode, {}).binArgs)).toBe(MASTRACODE_DEFAULT_MODEL)
  })

  it("lets a chosen model win over the default (composed after it, last --model wins)", () => {
    const { binArgs } = composeSpawn(mastracode, { options: { model: "openai/gpt-5.6-sol" } })
    expect(binArgs[binArgs.lastIndexOf("--model") + 1]).toBe("openai/gpt-5.6-sol")
    expect(binArgs.indexOf("mastracode@0.52.1")).toBe(1)
  })
})
