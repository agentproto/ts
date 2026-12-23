/**
 * The readable card: the daemon fills title, type, reason, subject, effect,
 * requester, control and state from the tool's declaration and the real
 * arguments. An invented tool stands in for any app tool.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { reachContentFromPreview } from "@agentproto/reach"

import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { maskedPreview } from "../approvals/masked-preview.js"
import { buildReadableCard, readToolCardDecl, TOOL_CARD_METADATA_KEY } from "../approvals/readable-card.js"
import { WEB_CLICK_CHANNEL, resetApprovalsRegistryForTests } from "../approvals/registry.js"
import { createSessionEventBus } from "../sessions/event-bus.js"

const keyCreate = {
  name: "Create key",
  metadata: {
    [TOOL_CARD_METADATA_KEY]: {
      title: "Create an access key",
      effect: "A new key works at once. Its secret is shown once, to the session that asks. It can be revoked with `key_revoke`.",
      fields: {
        consumer: { label: "For" },
        ratePerMinute: { label: "Limit", template: "{value} calls per minute" },
        allowedAliases: { label: "Access", template: "{count} models only, {items}", one: "1 model only, {items}", absent: "all models" },
      },
    },
  },
}

const card = (args: Record<string, unknown>, over = {}) =>
  buildReadableCard({
    title: "Approve Create key",
    target: "app:@demo/keys/key_create",
    category: "secret",
    categoryVerified: true,
    reason: "declared-default",
    control: "host",
    source: { type: "app", id: "Keys", verified: true },
    requester: { sessionId: "sess_1" },
    tool: keyCreate,
    args,
    state: "Waiting for an answer",
    ...over,
  })
const byTitle = (c: ReturnType<typeof card>) => Object.fromEntries(c.sections.map(s => [s.title, s.text]))

describe("the readable card of an invented key-creation tool", () => {
  it("with a model list: the list is named", () => {
    const c = card({ consumer: "blog-demo", ratePerMinute: 60, allowedAliases: ["fast", "precise"] })
    expect(c.title).toBe("Create an access key")
    expect(byTitle(c)).toEqual({
      Type: "Keys and access · Tool",
      Why: "Keys asks for approval by default",
      For: "blog-demo",
      Limit: "60 calls per minute",
      Access: "2 models only, fast and precise",
      Effect: keyCreate.metadata[TOOL_CARD_METADATA_KEY].effect,
      "Requested by": "The agent in session sess_1",
      Control: "The daemon runs the call after the answer and can stop it",
      State: "Waiting for an answer",
    })
  })
  it("without a model list (missing or empty): says all models", () => {
    expect(byTitle(card({ consumer: "blog-demo", ratePerMinute: 60 })).Access).toBe("all models")
    expect(byTitle(card({ consumer: "blog-demo", ratePerMinute: 60, allowedAliases: [] })).Access).toBe("all models")
  })
  it("one model uses the singular wording", () => {
    expect(byTitle(card({ allowedAliases: ["fast"] })).Access).toBe("1 model only, fast")
  })
  it("never shows raw JSON, and masks a sensitive field", () => {
    const c = card({ consumer: "x", options: { a: 1, nested: { b: 2 } }, apiKey: "sk-live-123", tags: ["a", "b", "c"] })
    const text = c.sections.map(s => s.text).join("\n")
    expect(text).not.toMatch(/[{}[\]]/)
    expect(text).not.toContain("sk-live-123")
    expect(byTitle(c)["Api key"]).toBe("hidden")
    expect(byTitle(c).Options).toBe("a: 1, nested: (details)")
    expect(byTitle(c).Tags).toBe("a, b and c")
  })
  it("a tool without a declaration lists its fields", () => {
    const c = card({ allowedAliases: ["a"], max_calls: 3 }, { tool: { name: "Create key" } })
    expect(c.title).toBe("Approve Create key")
    expect(byTitle(c)).toMatchObject({ "Allowed aliases": "a", "Max calls": "3" })
    expect(byTitle(c).Effect).toBeUndefined()
  })
  it("an unverified category says so; the operator is the requester when no session", () => {
    const c = card({}, { categoryVerified: false, requester: { operator: true } })
    expect(byTitle(c).Type).toBe("Keys and access (not verified) · Tool")
    expect(byTitle(c)["Requested by"]).toBe("The operator")
  })
  it("a bad declaration is ignored, not fatal", () => {
    expect(readToolCardDecl({ [TOOL_CARD_METADATA_KEY]: { title: 3, fields: { a: "x", b: { label: "B" } } } })).toEqual({ fields: { b: { label: "B" } } })
    expect(readToolCardDecl({ [TOOL_CARD_METADATA_KEY]: "x" })).toBeUndefined()
  })
})

describe("the engine writes the card into the preview the cards share", () => {
  let home: string
  let engine: ApprovalsEngine
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "approvals-card-"))
    engine = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL] })
  })
  afterEach(() => {
    engine.dispose()
    rmSync(home, { recursive: true, force: true })
    resetApprovalsRegistryForTests()
  })
  const open = (extra: Record<string, unknown>) =>
    engine.request({
      kind: "app-tool:@demo/keys/key_create", target: "app:@demo/keys/key_create", appId: "@demo/keys", title: "Approve Create key",
      preview: { args: maskedPreview({ consumer: "c" }) }, payload: { n: 1 },
      facts: { attested: true, source: { type: "app", id: "@demo/keys", verified: true }, control: "host", reason: "declared-default" },
      card: { tool: keyCreate, args: { consumer: "c", ratePerMinute: 5 } }, ...extra,
    } as never, { operator: true })

  it("title and preview carry the convention; the reach parser reads it", () => {
    const rec = open({})
    expect(rec.title).toBe("Create an access key")
    const content = reachContentFromPreview(rec.preview, rec.title)
    expect(content.summary).toBe("Create an access key")
    expect(content.sections.map(s => s.title)).toEqual(["Type", "Why", "For", "Limit", "Access", "Effect", "Requested by", "Control"])
    expect((rec.preview as { args: unknown }).args).toEqual({ consumer: "c" })
  })
  it("a network caller (no facts) cannot ask for the card", () => {
    const rec = open({ facts: undefined })
    expect(rec.title).toBe("Approve Create key")
    expect(rec.preview).toEqual({ args: { consumer: "c" } })
  })
})
