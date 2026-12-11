/**
 * Unit tests for sentinel auto-link (AIP-60 §6, step 4).
 *
 * `linkNow` (the awaitable twin of the production `onOpenedPr` hook) is
 * called directly with a fabricated `RecordOpenedPrInput` + a minimal
 * `AutoLinkSession` — this module's dependency on `SessionDescriptor` is
 * already narrowed to just `sentinelAutoWatch`, so no real session registry
 * is needed to exercise it.
 */

import { describe, expect, it } from "vitest"
import { createSentinelAutoLinker } from "../sentinel-autolink.js"
import { createSentinelStore } from "../sentinel-store.js"
import { createFakeSentinelProvider } from "../sentinel-providers/fake.js"
import { LOCAL_GH_SLUG } from "../sentinel-providers/local-gh.js"
import type { SentinelProviderHandle } from "../sentinel-providers/types.js"
import { OUTPUT_SCAN_ADAPTER, type RecordOpenedPrInput } from "../local-types.js"

const OPENED: RecordOpenedPrInput = {
  adapter: "claude-code",
  number: 42,
  url: "https://github.com/acme/widgets/pull/42",
}

function resolverFor(provider: SentinelProviderHandle) {
  return async (slug: string): Promise<SentinelProviderHandle | null> =>
    slug === provider.slug ? provider : null
}

describe("sentinel auto-link: workflow dispatch", () => {
  it("watches failed non-PR runs of the dispatched repo for the session, once", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
    const linker = createSentinelAutoLinker({
      store,
      resolveProvider: resolverFor(provider),
      autoWatchPrs: async () => true,
      resolveSessionRepo: async () => "acme/widgets",
      now: () => 1_000,
    })

    await linker.linkDispatchNow("sess_1", {}, {})
    await linker.linkDispatchNow("sess_1", {}, {})

    const sentinels = store.list()
    expect(sentinels).toHaveLength(1)
    const s = sentinels[0]!
    expect(s.spec.match).toEqual([{ subject: "github:acme/widgets", types: ["github.workflow_run.completed"] }])
    expect(s.spec.target).toEqual({ kind: "session", sessionId: "sess_1", urgency: "next-turn" })
    expect(s.spec.until).toEqual({ kind: "at", ms: 1_000 + 6 * 60 * 60_000 })
    expect(s.spec.label).toBe("auto:runs:acme/widgets")
  })

  it("an explicit -R repo wins, and opt-out / autoWatchPrs:false create nothing", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
    const on = createSentinelAutoLinker({ store, resolveProvider: resolverFor(provider), autoWatchPrs: async () => true })
    await on.linkDispatchNow("sess_1", {}, { sentinelAutoWatch: false })
    expect(store.list()).toHaveLength(0)
    await on.linkDispatchNow("sess_1", {}, {}) // no repo resolvable
    expect(store.list()).toHaveLength(0)
    await on.linkDispatchNow("sess_1", { repo: "acme/gadgets" }, {})
    expect(store.list().map(x => x.spec.match[0]!.subject)).toEqual(["github:acme/gadgets"])

    const off = createSentinelAutoLinker({ store, resolveProvider: resolverFor(provider), autoWatchPrs: async () => false })
    await off.linkDispatchNow("sess_2", { repo: "acme/widgets" }, {})
    expect(store.list()).toHaveLength(1)
  })
})

describe("sentinel auto-link", () => {
  it("an executor-opened PR creates exactly one sentinel", async () => {
    const store = createSentinelStore({ persist: false })
    // The fake's slug must match LOCAL_GH_SLUG — auto-link always resolves
    // that exact provider slug (design §6: "auto-select ... local-gh for now").
    const provider = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
    const linker = createSentinelAutoLinker({
      store,
      resolveProvider: resolverFor(provider),
      autoWatchPrs: async () => true,
    })

    await linker.linkNow("sess_1", OPENED, {})

    const sentinels = store.list()
    expect(sentinels).toHaveLength(1)
    const s = sentinels[0]!
    expect(s.provider).toBe(LOCAL_GH_SLUG)
    expect(s.spec.match).toEqual([{ subject: "github:acme/widgets#42", types: expect.any(Array) }])
    expect(s.spec.until).toEqual({ kind: "subject_terminal" })
    expect(s.spec.target).toEqual({ kind: "session", sessionId: "sess_1", urgency: "next-turn" })
    expect(s.spec.label).toBe("auto:pr#42")
    expect(s.spec.group).toBe("sess_1")
  })

  it("a PR url merely mentioned in a session's output (output-scan) creates no sentinel", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
    const linker = createSentinelAutoLinker({
      store,
      resolveProvider: resolverFor(provider),
      autoWatchPrs: async () => true,
    })

    await linker.linkNow("sess_supervisor", { ...OPENED, adapter: OUTPUT_SCAN_ADAPTER }, {})
    expect(store.list()).toEqual([])

    // The same PR reported by an adapter that proves creation is still watched.
    await linker.linkNow("sess_child", OPENED, {})
    expect(store.list()).toHaveLength(1)
    expect(store.list()[0]!.spec.target).toMatchObject({ sessionId: "sess_child" })
  })

  it("config.sentinel.autoWatchUrgency sets the sentinel's delivery urgency", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
    const linker = createSentinelAutoLinker({
      store,
      resolveProvider: resolverFor(provider),
      autoWatchPrs: async () => true,
      autoWatchUrgency: async () => "fyi",
    })

    await linker.linkNow("sess_1", OPENED, {})

    expect(store.list()[0]!.spec.target).toEqual({ kind: "session", sessionId: "sess_1", urgency: "fyi" })
  })

  it("a re-run (the reconciler observing the same PR again) does not duplicate the sentinel", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
    const linker = createSentinelAutoLinker({
      store,
      resolveProvider: resolverFor(provider),
      autoWatchPrs: async () => true,
    })

    await linker.linkNow("sess_1", OPENED, {})
    await linker.linkNow("sess_1", OPENED, {}) // reconciler lane B re-polls, or lane A + B both fire
    await linker.linkNow("sess_1", OPENED, {})

    expect(store.list()).toHaveLength(1)
  })

  it("two concurrent opens of the same PR for the same session create one sentinel", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
    const slowProvider: SentinelProviderHandle = {
      ...provider,
      slug: provider.slug,
      create: async (...args) => {
        await new Promise(resolve => setTimeout(resolve, 10))
        return provider.create(...args)
      },
    }
    const linker = createSentinelAutoLinker({
      store,
      resolveProvider: resolverFor(slowProvider),
      autoWatchPrs: async () => true,
    })

    await Promise.all([
      linker.linkNow("sess_1", OPENED, {}),
      linker.linkNow("sess_1", { ...OPENED, adapter: "gh" }, {}),
    ])

    expect(store.list()).toHaveLength(1)
  })

  it("concurrent opens recorded on a retired row and its successor resolve to one sentinel", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
    const linker = createSentinelAutoLinker({
      store,
      resolveProvider: resolverFor(provider),
      autoWatchPrs: async () => true,
      resolveTargetSession: id => (id === "sess_old" ? "sess_new" : id),
    })

    await Promise.all([linker.linkNow("sess_old", OPENED, {}), linker.linkNow("sess_new", OPENED, {})])

    expect(store.list()).toHaveLength(1)
    expect(store.list()[0]!.spec.target).toMatchObject({ sessionId: "sess_new" })
  })

  it("a failed create releases the in-flight claim so a later open can retry", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
    let fail = true
    const flaky: SentinelProviderHandle = {
      ...provider,
      slug: provider.slug,
      create: async (...args) => {
        if (fail) throw new Error("boom")
        return provider.create(...args)
      },
    }
    const linker = createSentinelAutoLinker({
      store,
      resolveProvider: resolverFor(flaky),
      autoWatchPrs: async () => true,
      log: () => {},
    })

    await linker.linkNow("sess_1", OPENED, {})
    expect(store.list()).toHaveLength(0)
    fail = false
    await linker.linkNow("sess_1", OPENED, {})
    expect(store.list()).toHaveLength(1)
  })

  it("a per-spawn opt-out (sentinelAutoWatch: false) creates no sentinel", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
    const linker = createSentinelAutoLinker({
      store,
      resolveProvider: resolverFor(provider),
      autoWatchPrs: async () => true,
    })

    await linker.linkNow("sess_1", OPENED, { sentinelAutoWatch: false })

    expect(store.list()).toEqual([])
  })

  it("config.sentinel.autoWatchPrs: false creates no sentinel", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
    const linker = createSentinelAutoLinker({
      store,
      resolveProvider: resolverFor(provider),
      autoWatchPrs: async () => false,
    })

    await linker.linkNow("sess_1", OPENED, {})

    expect(store.list()).toEqual([])
  })

  it("a non-github PR url is a silent no-op (local-gh has nothing to watch)", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
    const linker = createSentinelAutoLinker({
      store,
      resolveProvider: resolverFor(provider),
      autoWatchPrs: async () => true,
    })

    await linker.linkNow(
      "sess_1",
      { adapter: "claude-code", number: 1, url: "https://gitlab.com/acme/widgets/-/merge_requests/1" },
      {},
    )

    expect(store.list()).toEqual([])
  })

  it("an unavailable provider is a logged no-op, not a throw", async () => {
    const store = createSentinelStore({ persist: false })
    const messages: string[] = []
    const linker = createSentinelAutoLinker({
      store,
      resolveProvider: async () => null,
      autoWatchPrs: async () => true,
      log: line => messages.push(line),
    })

    await expect(linker.linkNow("sess_1", OPENED, {})).resolves.toBeUndefined()
    expect(store.list()).toEqual([])
    expect(messages.some(m => m.includes("unavailable"))).toBe(true)
  })

  it("two different PRs opened by the same session get two independent sentinels", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
    const linker = createSentinelAutoLinker({
      store,
      resolveProvider: resolverFor(provider),
      autoWatchPrs: async () => true,
    })

    await linker.linkNow("sess_1", OPENED, {})
    await linker.linkNow("sess_1", { adapter: "claude-code", number: 7, url: "https://github.com/acme/widgets/pull/7" }, {})

    const sentinels = store.list()
    expect(sentinels).toHaveLength(2)
    expect(sentinels.map(s => s.spec.group)).toEqual(["sess_1", "sess_1"])
  })
})

describe("sentinel auto-link — superseded sessions (restart / continue)", () => {
  // A sandboxed session restarted onto a fresh box gets a NEW id; the old
  // row's exit-time reconcile can still record the PR afterwards. The
  // sentinel must land on the live successor, and the successor recording
  // the same PR again must not create a second one.
  it("targets the successor of a superseded session, once", async () => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
    const continuedTo: Record<string, string> = { sess_old: "sess_new" }
    const linker = createSentinelAutoLinker({
      store,
      resolveProvider: resolverFor(provider),
      autoWatchPrs: async () => true,
      resolveTargetSession: id => continuedTo[id] ?? id,
    })

    await linker.linkNow("sess_old", OPENED, {})
    await linker.linkNow("sess_new", OPENED, {})

    expect(store.list()).toHaveLength(1)
    const s = store.list()[0]!
    expect(s.spec.target).toMatchObject({ kind: "session", sessionId: "sess_new" })
    expect(s.spec.group).toBe("sess_new")
  })
})

describe("sentinel auto-link — owner is the recording session and its live parent", () => {
  const make = (parents: Record<string, string>) => {
    const store = createSentinelStore({ persist: false })
    const provider = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
    const linker = createSentinelAutoLinker({
      store,
      resolveProvider: resolverFor(provider),
      autoWatchPrs: async () => true,
      resolveParentSession: id => parents[id],
    })
    return { store, linker }
  }

  it("a PR recorded on an executor also reaches its supervisor, once each", async () => {
    const { store, linker } = make({ sess_exec: "sess_sup" })

    await linker.linkNow("sess_exec", OPENED, {})
    await linker.linkNow("sess_exec", OPENED, {})

    const targets = store.list().map(s => (s.spec.target.kind === "session" ? s.spec.target.sessionId : ""))
    expect(targets.sort()).toEqual(["sess_exec", "sess_sup"])
    for (const s of store.list()) expect(s.spec.group).toBe(s.spec.target.kind === "session" ? s.spec.target.sessionId : "")
  })

  it("a session with no live parent gets a single sentinel", async () => {
    const { store, linker } = make({})
    await linker.linkNow("sess_exec", OPENED, {})
    expect(store.list()).toHaveLength(1)
  })

  it("the supervisor's sentinel survives an executor that was already watched", async () => {
    const { store, linker } = make({ sess_exec: "sess_sup" })
    await linker.linkNow("sess_sup", OPENED, {})
    await linker.linkNow("sess_exec", OPENED, {})
    expect(store.list()).toHaveLength(2)
  })
})
