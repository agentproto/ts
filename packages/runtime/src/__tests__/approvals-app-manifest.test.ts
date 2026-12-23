/**
 * What an app declares about its own approval requests (APP.md `approvals:`):
 * checked at install, and read by the engine through the installed record.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { APP_APPROVAL_CATEGORIES } from "@agentproto/app"

import { approvalsDeclError, appManifestOf } from "../apps/approval-manifest.js"
import { APPROVAL_CATEGORIES } from "../approvals/classification.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL, resetApprovalsRegistryForTests } from "../approvals/registry.js"
import { createSessionEventBus } from "../sessions/event-bus.js"

describe("the category list of the manifest and of the daemon", () => {
  it("is the same list", () => {
    expect([...APP_APPROVAL_CATEGORIES]).toEqual([...APPROVAL_CATEGORIES])
  })
})

describe("approvalsDeclError (install-time check)", () => {
  const app = { exposes: { agents: [], workflows: [], tools: [{ id: "imported:mail/send" }] } } as never
  it("accepts a kind, a target of this app and a target of an import it names", () => {
    expect(
      approvalsDeclError("@a/forge", { categories: { key_create: "secret", "app:@a/forge/key_create": "secret", "mail/send": "outbound" }, controls: ["app:@a/forge/key_create"] }, app),
    ).toBeUndefined()
  })
  it.each([
    ["another app's target", { categories: { "app:other/x": "secret" } }],
    ["an import it does not use", { categories: { "crm/send": "outbound" } }],
    ["a space an app may not declare", { controls: ["action:device:pair"] }],
    ["a malformed target", { categories: { "app:@a/forge/": "secret" } }],
    ["an unknown category", { categories: { k: "nonsense" } }],
  ])("refuses %s", (_label, decl) => {
    expect(approvalsDeclError("@a/forge", decl as never, app)).toMatch(/approvals\./)
  })
  it.each([
    ["app-tool:@a/forge/key_create", true],
    ["imported-tool:mail/send", true],
    ["app-tool:other/x", false],
    ["imported-tool:crm/send", false],
    ["harness-tool:claude-code/Bash", false],
  ])("a tool kind %s is read as the target it names (accepted: %s)", (key, ok) => {
    const err = approvalsDeclError("@a/forge", { categories: { [key]: "secret" } }, app)
    if (ok) expect(err).toBeUndefined()
    else expect(err).toMatch(/approvals\.categories/)
  })
  it("a plain word with a slash is read as an imported target", () => {
    expect(approvalsDeclError("@a/forge", { controls: ["mail/send"] }, app)).toBeUndefined()
    expect(approvalsDeclError("@a/forge", { controls: ["nope/send"] }, app)).toMatch(/import this app does not use/)
  })
  it("nothing declared is fine", () => {
    expect(approvalsDeclError("@a/forge", undefined, app)).toBeUndefined()
    expect(appManifestOf(undefined)).toBeUndefined()
    expect(appManifestOf({ approvals: { controls: ["k"] } })).toEqual({ controls: ["k"] })
  })
})

describe("the engine reads the installed app's declaration", () => {
  let home: string
  let engine: ApprovalsEngine
  const installed = { "@a/forge": { approvals: { categories: { "app:@a/forge/key_create": "secret" as const, "app-tool:@a/forge/key_create": "secret" as const }, controls: ["app:@a/forge/key_create"] } } }
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "approvals-manifest-"))
    engine = createApprovalsEngine({
      homeDir: home,
      sessionEvents: createSessionEventBus(),
      channels: [WEB_CLICK_CHANNEL],
      appManifest: id => appManifestOf(installed[id as keyof typeof installed]),
    })
  })
  afterEach(() => {
    engine.dispose()
    rmSync(home, { recursive: true, force: true })
    resetApprovalsRegistryForTests()
  })
  const open = (input: Record<string, unknown>) =>
    engine.request({ kind: "k", title: "t", preview: {}, payload: { n: Math.random() }, ...input } as never, { operator: true })

  it("a daemon-written request of the app gets its declared category and control, verified", () => {
    const rec = open({ appId: "@a/forge", target: "app:@a/forge/key_create", facts: { attested: true } })
    expect(rec).toMatchObject({ category: "secret", categoryVerified: true, control: "service" })
  })
  it("the same request over HTTP (no facts) gets the category unverified and no control", () => {
    const rec = open({ appId: "@a/forge", target: "app:@a/forge/key_create" })
    expect(rec).toMatchObject({ category: "secret", categoryVerified: false })
    expect(rec.control).toBeUndefined()
  })
  it("a category declared by the tool kind the daemon writes is applied", () => {
    const rec = engine.request({ kind: "app-tool:@a/forge/key_create", title: "t", preview: {}, payload: { n: 2 }, appId: "@a/forge", facts: { attested: true } } as never, { operator: true })
    expect(rec).toMatchObject({ category: "secret", categoryVerified: true })
  })
  it("an app that declared nothing changes nothing", () => {
    expect(open({ appId: "@a/other", target: "app:@a/other/x", facts: { attested: true } }).control).toBeUndefined()
  })
})
