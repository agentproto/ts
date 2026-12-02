/**
 * `sentinel_watch` is idempotent per (subject, target session): a second
 * watch on a subject the session already watches joins the existing sentinel
 * instead of creating a twin that would deliver every event twice.
 */

import { describe, expect, it } from "vitest"

import { createSentinelStore, type SentinelStore } from "../sentinel-store.js"
import { createSentinelWatch, type SentinelWatchDeps } from "../sentinel-tools.js"
import { createFakeSentinelProvider } from "../sentinel-providers/fake.js"
import { GITHUB_DEFAULT_PR_TYPES } from "../sentinel-github-normalize.js"
import { singleMatch } from "../sentinel-providers/types.js"

const PR_URL = "https://github.com/example-org/example-repo/pull/7"
const SUBJECT = "github:example-org/example-repo#7"

function setup(): { store: SentinelStore; deps: SentinelWatchDeps; created: () => number } {
  const store = createSentinelStore({ persist: false })
  const localGh = createFakeSentinelProvider({ slug: "local-gh" })
  const webhook = createFakeSentinelProvider({ slug: "webhook" })
  let creates = 0
  const countingCreate = localGh.create.bind(localGh)
  localGh.create = async (...args) => {
    creates++
    return countingCreate(...args)
  }
  const deps: SentinelWatchDeps = {
    store,
    resolveProvider: async slug => (slug === "local-gh" ? localGh : slug === "webhook" ? webhook : null),
    isSessionAlive: () => true,
    publicUrl: () => undefined,
  }
  return { store, deps, created: () => creates }
}

/** What the PR auto-link leaves behind when the session opened the PR. */
function autoLinked(store: SentinelStore, sessionId: string) {
  return store.create({
    provider: "local-gh",
    handle: { provider: "local-gh", remoteId: SUBJECT, cursor: "0" },
    spec: {
      match: singleMatch(SUBJECT, [...GITHUB_DEFAULT_PR_TYPES]),
      until: { kind: "subject_terminal" },
      target: { kind: "session", sessionId, urgency: "next-turn" },
      provider: "local-gh",
      label: "auto:pr#7",
      group: sessionId,
    },
  })
}

const watchesOn = (store: SentinelStore, sessionId: string) =>
  store.list().filter(s => s.spec.target.kind === "session" && s.spec.target.sessionId === sessionId)

describe("sentinel_watch idempotency", () => {
  it("watching the same PR twice for the same session returns the first sentinel", async () => {
    const { store, deps, created } = setup()
    const first = await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: "sess_supervisor" })
    const second = await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: "sess_supervisor" })

    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    expect(second.sentinel.id).toBe(first.sentinel.id)
    expect(second.reused).toBe(true)
    expect(first.reused).toBeUndefined()
    expect(watchesOn(store, "sess_supervisor")).toHaveLength(1)
    expect(created()).toBe(1)
  })

  it("an explicit watch after the PR auto-link joins the auto-linked sentinel and merges the request", async () => {
    const { store, deps, created } = setup()
    const auto = autoLinked(store, "sess_supervisor")

    const result = await createSentinelWatch(deps, {
      prUrl: PR_URL,
      sessionId: "sess_supervisor",
      types: ["github.check_suite.completed", "github.check_run.completed"],
      urgency: "steer",
      batchMs: 60_000,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.sentinel.id).toBe(auto.id)
    expect(result.reused).toBe(true)
    expect(created()).toBe(0)
    expect(watchesOn(store, "sess_supervisor")).toHaveLength(1)
    const merged = store.get(auto.id)!
    expect(merged.spec.match[0]!.types).toEqual([...GITHUB_DEFAULT_PR_TYPES, "github.check_run.completed"])
    expect(merged.spec.target).toMatchObject({ urgency: "steer", batchMs: 60_000 })
    expect(merged.spec.label).toBe("auto:pr#7")
  })

  it("a less eager request never lowers the existing urgency, and until: never outlives subject_terminal", async () => {
    const { store, deps } = setup()
    const auto = autoLinked(store, "sess_supervisor")

    await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: "sess_supervisor", urgency: "fyi", until: "never" })

    const merged = store.get(auto.id)!
    expect(merged.spec.target).toMatchObject({ urgency: "next-turn" })
    expect(merged.spec.until).toEqual({ kind: "never" })
  })

  it("two concurrent watches for the same pair create one sentinel", async () => {
    const { store, deps, created } = setup()
    const [a, b] = await Promise.all([
      createSentinelWatch(deps, { prUrl: PR_URL, sessionId: "sess_supervisor" }),
      createSentinelWatch(deps, { prUrl: PR_URL, sessionId: "sess_supervisor" }),
    ])

    expect(a.ok && b.ok).toBe(true)
    if (!a.ok || !b.ok) return
    expect(a.sentinel.id).toBe(b.sentinel.id)
    expect(watchesOn(store, "sess_supervisor")).toHaveLength(1)
    expect(created()).toBe(1)
  })

  it("another session, an ended watch or an explicitly different provider still get their own sentinel", async () => {
    const { store, deps } = setup()
    const auto = autoLinked(store, "sess_child")

    const other = await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: "sess_supervisor" })
    expect(other.ok && other.sentinel.id !== auto.id).toBe(true)

    store.update(auto.id, { status: "expired" })
    const afterEnd = await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: "sess_child" })
    expect(afterEnd.ok && afterEnd.sentinel.id !== auto.id && !afterEnd.reused).toBe(true)

    const viaWebhook = await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: "sess_supervisor", provider: "webhook" })
    expect(viaWebhook.ok && other.ok && viaWebhook.sentinel.id !== other.sentinel.id).toBe(true)
  })
})
