/**
 * GitHub natural keys and the natural-key check that runs before delivery
 * (AIP-60, feeds).
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { createFeedRegistry } from "../sentinel-feeds.js"
import { githubFeedKeyOfSpec, githubNaturalKeys } from "../sentinel-natural-key.js"
import { createSentinelRuntime, type SentinelRuntimeRegistry } from "../sentinel-runtime.js"
import { createSentinelStore } from "../sentinel-store.js"
import { createFakeSentinelProvider, makeFakeEvent } from "../sentinel-providers/fake.js"
import { singleMatch, type SentinelEvent, type SentinelProviderHandle } from "../sentinel-providers/types.js"
import type { SendMessageResult } from "../local-types.js"

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const ev = (type: string, data: Record<string, unknown>): SentinelEvent =>
  makeFakeEvent({ id: "x", type, subject: "github:o/r#5", data: { repo: "o/r", number: 5, ...data } })

describe("githubNaturalKeys", () => {
  it("derives the table of keys from stable state", () => {
    expect(githubNaturalKeys(ev("github.pull_request.opened", {}))).toEqual(["pr:o/r#5:opened"])
    expect(githubNaturalKeys(ev("github.pull_request.ready_for_review", { head_sha: "s1" }))).toEqual(["pr:o/r#5:ready:s1"])
    expect(githubNaturalKeys(ev("github.pull_request.closed", { merged: true, closed_at: "T" }))).toEqual(["pr:o/r#5:closed:merged:T"])
    expect(githubNaturalKeys(ev("github.pull_request.closed", { merged: false, closed_at: "T" }))).toEqual(["pr:o/r#5:closed:unmerged:T"])
    expect(githubNaturalKeys(ev("github.pull_request.synchronize", { head_sha: "s2" }))).toEqual(["pr:o/r#5:head:s2"])
    expect(githubNaturalKeys(ev("github.pull_request_review.submitted", { review_id: 9 }))).toEqual(["pr:o/r#5:review:9"])
  })

  it("a close, reopen, close cycle is two facts", () => {
    const a = githubNaturalKeys(ev("github.pull_request.closed", { merged: false, closed_at: "T1" }))
    const b = githubNaturalKeys(ev("github.pull_request.closed", { merged: false, closed_at: "T2" }))
    expect(a).not.toEqual(b)
  })

  it("a verdict summarising several suites carries one key per suite; a push suite carries its own", () => {
    const rollup = githubNaturalKeys(
      ev("github.check_suite.completed", {
        head_sha: "s1",
        suites: [
          { app: "GitHub Actions", workflow: "CI", conclusion: "success" },
          { app: "Other App", conclusion: "success" },
        ],
      }),
    )
    expect(rollup).toHaveLength(2)
    const push = githubNaturalKeys(ev("github.check_suite.completed", { head_sha: "s1", app: "Other App", conclusion: "success" }))
    expect(rollup).toContain(push![0])
    const run = githubNaturalKeys(ev("github.workflow_run.completed", { head_sha: "s1", name: "CI", conclusion: "success" }))
    expect(rollup).toContain(run![0])
  })

  it("an event with no twin has no key", () => {
    expect(githubNaturalKeys(ev("github.issue_comment.created", {}))).toBeUndefined()
    expect(githubNaturalKeys(ev("github.pull_request.closed", { merged: true }))).toBeUndefined()
  })

  it("scopes a spec to its repository feed", () => {
    expect(githubFeedKeyOfSpec({ match: singleMatch("github:o/r#5") })).toBe("github:o/r")
    expect(githubFeedKeyOfSpec({ match: singleMatch("github:o/r*") })).toBe("github:o/r")
    expect(githubFeedKeyOfSpec({ match: [{ subject: "github:o/a" }, { subject: "github:o/b" }] })).toBeUndefined()
    expect(githubFeedKeyOfSpec({ match: singleMatch("fake:w") })).toBeUndefined()
  })
})

describe("natural-key check before delivery", () => {
  const ok: SendMessageResult = { messageId: "m", delivered: { via: "turn" }, queued: false, urgencyApplied: "next-turn" }

  function rig(filePath: string, failSends = 0, shared?: { store: ReturnType<typeof createSentinelStore>; sentinelId: string }) {
    const feeds = createFeedRegistry({ filePath })
    const store = shared?.store ?? createSentinelStore({ persist: false })
    const base = createFakeSentinelProvider({ subjects: ["github"] })
    // A provider that declares the natural-key capabilities on top of the fake one.
    const provider = Object.assign(base, {
      feedKey: githubFeedKeyOfSpec,
      naturalKey: githubNaturalKeys,
    }) as SentinelProviderHandle
    const sentinel = (shared && store.get(shared.sentinelId)) || store.create({
      provider: "fake",
      handle: { provider: "fake", cursor: "0" },
      spec: { match: singleMatch("github:o/r#5", ["github.*"]), until: { kind: "never" }, target: { kind: "session", sessionId: "s1", urgency: "next-turn" } },
    })
    let remaining = failSends
    const sent: string[] = []
    const registry: SentinelRuntimeRegistry = {
      async sendMessage(msg) {
        if (remaining-- > 0) throw new Error("boom")
        sent.push(msg.text)
        return ok
      },
    }
    const dir = mkdtempSync(join(tmpdir(), "nk-"))
    dirs.push(dir)
    const runtime = createSentinelRuntime({
      store,
      registry,
      feeds,
      resolveProvider: async () => provider,
      isSessionAlive: () => true,
      restartSession: async id => id,
      ledgerPath: join(dir, "l.jsonl"),
      parkedPath: join(dir, "p.jsonl"),
      log: () => {},
    })
    return { runtime, sentinel, sent, feeds, store }
  }

  const closed = (id: string): SentinelEvent =>
    makeFakeEvent({ id, type: "github.pull_request.closed", subject: "github:o/r#5", subjects: ["github:o/r#5", "github:o/r"], data: { repo: "o/r", number: 5, merged: true, closed_at: "T" } })

  it("drops a second report of the same fact under a different id, and remembers it across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nk-file-"))
    dirs.push(dir)
    const filePath = join(dir, "sentinel-feeds.json")
    const a = rig(filePath)
    await a.runtime.deliverPushed(a.sentinel.id, [closed("evt_push")])
    await a.runtime.deliverPushed(a.sentinel.id, [closed("evt_snapshot")])
    expect(a.sent).toHaveLength(1)

    // A fresh daemon over the same file: the window was persisted.
    const b = rig(filePath, 0, { store: a.store, sentinelId: a.sentinel.id })
    await b.runtime.deliverPushed(b.sentinel.id, [closed("evt_later")])
    expect(b.sent).toHaveLength(0)
  })

  it("does not record a fact whose delivery failed: the retry is delivered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nk-fail-"))
    dirs.push(dir)
    const t = rig(join(dir, "f.json"), 1)
    const first = await t.runtime.deliverPushed(t.sentinel.id, [closed("evt_1")])
    expect(first.failed).toBe(true)
    await t.runtime.deliverPushed(t.sentinel.id, [closed("evt_2")])
    expect(t.sent).toHaveLength(1)
  })
})
