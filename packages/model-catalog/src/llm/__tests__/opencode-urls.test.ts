import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { resolveLlmModelRoute } from "../../route-identity/index.js"
import { OPENCODE_ENDPOINT_URLS } from "../opencode.js"
import { OPENCODE_GO_ROUTES } from "../opencode-go-routes.generated.js"
import { OPENCODE_ZEN_ROUTES } from "../opencode-zen-routes.generated.js"

const SNAPSHOTS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "catalog-sync", "snapshots")
const apiOf = (file: string, provider: string): string =>
  (JSON.parse(readFileSync(join(SNAPSHOTS, file), "utf8")) as Record<string, { api: string }>)[provider]!.api

// Neither URL is marked as "the one that works". Observed 2026-12-12: a keyed
// chat completions call on /zen/v1 authenticated the key (HTTP 429
// FreeUsageLimitError, no model served). /inference/openai/v1 was not called.
describe("OpenCode endpoint URLs", () => {
  it("the pinned source still publishes the api we recorded (a move on their side shows here)", () => {
    expect(apiOf("llm-opencode-zen.json", "opencode")).toBe(OPENCODE_ENDPOINT_URLS.opencode.publishedApi)
    expect(apiOf("llm-opencode-go.json", "opencode-go")).toBe(OPENCODE_ENDPOINT_URLS["opencode-go"].publishedApi)
  })

  it("the route resolver serves the recorded base URL, for Zen and Go", () => {
    const zen = Object.keys(OPENCODE_ZEN_ROUTES)[0]!
    const go = Object.keys(OPENCODE_GO_ROUTES)[0]!
    expect(resolveLlmModelRoute(zen)?.transport.baseUrl).toBe(OPENCODE_ENDPOINT_URLS.opencode.baseUrl)
    expect(resolveLlmModelRoute(go)?.transport.baseUrl).toBe(OPENCODE_ENDPOINT_URLS["opencode-go"].baseUrl)
  })

  it("every URL is https on the same host", () => {
    for (const u of Object.values(OPENCODE_ENDPOINT_URLS)) {
      expect(new URL(u.baseUrl).protocol).toBe("https:")
      expect(new URL(u.baseUrl).host).toBe(new URL(u.publishedApi).host)
    }
  })
})
