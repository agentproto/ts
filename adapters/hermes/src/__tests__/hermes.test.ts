import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it, expect } from "vitest"
import {
  MAX_HERMES_SYSTEM_PROMPT_CHARS,
  bundledHermesSystemPromptPluginDir,
  hermes,
  hermesRuntime,
} from "../index.js"
import { probeHermesBin } from "./hermes-bin-capability.js"

describe("@agentproto/adapter-hermes", () => {
  it("exposes a validated AIP-45 handle", () => {
    expect(hermes.id).toBe("hermes")
    expect(hermes.protocol).toBe("acp")
    expect(hermes.acp).toBe("./hermes-acp.ACP.md")
    expect(hermes.bin).toBe("hermes")
    expect(hermes.bin_args).toEqual(["acp"])
  })

  it("accepts hermes 1.x only together with a private home per session", () => {
    expect(hermes.version_check.range).toBe(">=0.13.0 <2.0.0")
    expect(hermes.stateHome).toMatchObject({ env: "HERMES_HOME", isolate: "always" })
  })

  it("has no mode that passes --ignore-user-config, which 1.x refuses over ACP", () => {
    for (const mode of hermes.modes ?? []) expect(mode.bin_args_prepend ?? []).toEqual([])
  })

  it("declares ACP-compatible capabilities", () => {
    expect(hermes.capabilities?.streaming).toBe(true)
    expect(hermes.capabilities?.tool_calls).toBe(true)
    expect(hermes.capabilities?.bidirectional).toBe(true)
  })

  it("declares model routing slots", () => {
    // Cheap OpenRouter coder by default (hermes is the budget delegation arm).
    expect(hermes.models?.default).toBe("z-ai/glm-5.2@openrouter")
    // hermes ignores the ACP session model config — model is applied via a
    // `/model <id>` control turn (AgentCliModels.apply).
    expect(hermes.models?.apply).toBe("command")
  })

  it("reserves Anthropic models for the claude-code adapter", () => {
    // No anthropic env slot, no anthropic model on the menu, and a hard
    // deny so an explicit `anthropic/…` request is refused at compose time.
    expect(hermes.models?.env?.anthropic).toBeUndefined()
    expect(hermes.models?.allowed).not.toContain("anthropic/claude-opus-4-7")
    expect(hermes.models?.deny).toContain("anthropic/*")
    expect(hermes.models?.deny).toContain("claude-*")
  })

  it("generates OpenRouter model ids in canonical `vendor/product@route` format", () => {
    // Regression test for a format bug: generated OpenRouter entries must use
    // the `@openrouter` suffix (route-identity canonical form), NOT an
    // `openrouter/<vendor>/<id>` 3-segment prefix — the latter fails route
    // parsing. Note: `openrouter/auto@openrouter` is valid — the vendor name
    // IS "openrouter" there, so a bare startsWith check would false-positive.
    const allowed = hermes.models?.allowed ?? []
    const openrouterEntries = allowed.filter(
      (entry): entry is { id: string; provider: string } =>
        typeof entry !== "string" && entry.provider === "openrouter",
    )
    expect(openrouterEntries.length).toBeGreaterThan(0)
    for (const entry of openrouterEntries) {
      expect(entry.id).toMatch(/@openrouter$/)
      // Must be `vendor/product@openrouter` (2 segments before @), never
      // `openrouter/vendor/product` (3-segment prefix without @route suffix).
      const beforeRoute = entry.id.replace(/@openrouter$/, "")
      const segments = beforeRoute.split("/")
      expect(segments.length).toBeLessThanOrEqual(2)
    }
  })

  it("declares persistent session policy", () => {
    expect(hermes.session?.mode).toBe("persistent")
    expect(hermes.session?.idle_timeout_ms).toBe(1_800_000)
  })

  // The channel itself: the driver writes the AGENT.md text to a file and
  // points this env var at it; the bundled plugin reads the SAME var. The
  // cross-check below keeps the two declarations from drifting apart.
  it("declares the env-file system-prompt channel", () => {
    expect(hermes.systemPrompt).toEqual({
      via: "env-file",
      env: "AGENTPROTO_SYSTEM_PROMPT_FILE",
      maxChars: MAX_HERMES_SYSTEM_PROMPT_CHARS,
    })
    expect(MAX_HERMES_SYSTEM_PROMPT_CHARS).toBe(7500)
  })

  it("the bundled plugin reads the env var the manifest points at", () => {
    const decl = hermes.systemPrompt
    expect(decl?.via).toBe("env-file")
    const envVar = decl?.via === "env-file" ? decl.env : undefined
    expect(envVar).toBeDefined()
    const plugin = readFileSync(
      join(bundledHermesSystemPromptPluginDir(), "__init__.py"),
      "utf8",
    )
    expect(plugin).toContain(`"${envVar}"`)
  })

  it("hermesRuntime returns a runtime bound to the hermes handle", () => {
    const runtime = hermesRuntime()
    expect(runtime.definition).toBe(hermes)
    expect(typeof runtime.start).toBe("function")
  })

  // Smoke test gated on a runtime probe of HERMES_BIN — the binary must
  // exist AND execute (a `--version` spawn), not merely be named in the env.
  // A stale path skips loudly instead of failing on every local run; any
  // ambiguous probe outcome keeps the test running so it can fail honestly.
  // Only runs on a developer's box with hermes installed locally. Keeps CI
  // green without skipping the load-bearing real-spawn coverage.
  const hermesBin = probeHermesBin()
  if (!hermesBin.supported) {
    console.log(`[skip] hermes smoke (real spawn): ${hermesBin.reason}`)
  }
  it.skipIf(!hermesBin.supported)(
    "spawns hermes and completes a turn",
    async () => {
      const runtime = hermesRuntime()
      const session = await runtime.start({
        env: {
          OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? "",
        },
      })
      try {
        const events: string[] = []
        for await (const evt of session.send({
          role: "user",
          content: "say hello in one word",
        })) {
          events.push(evt.kind)
          if (evt.kind === "turn-end") break
        }
        expect(events).toContain("turn-end")
      } finally {
        await session.close()
      }
    },
    30_000,
  )
})
