/**
 * One sentinel per (PR, session) across both creation paths: the PR auto-link
 * (`sentinel-autolink.ts`, fired when a session's PR is recorded) and an
 * explicit `sentinel_watch` (for example a client hook that runs
 * `agentproto sentinel watch pr <url>` right after `gh pr create`). Both fire
 * within milliseconds of each other, so neither sees the other's sentinel in
 * the store while its provider `create()` is still in flight.
 */

import { describe, expect, it } from "vitest"

import { createSentinelAutoLinker } from "../sentinel-autolink.js"
import { GITHUB_DEFAULT_PR_TYPES } from "../sentinel-github-normalize.js"
import { createFakeSentinelProvider } from "../sentinel-providers/fake.js"
import { LOCAL_GH_SLUG } from "../sentinel-providers/local-gh.js"
import type { SentinelProviderHandle } from "../sentinel-providers/types.js"
import { createSentinelStore, type SentinelStore } from "../sentinel-store.js"
import { createSentinelWatch, type SentinelWatchDeps } from "../sentinel-tools.js"
import type { MessageUrgency } from "../local-types.js"
import type { RecordOpenedPrInput } from "../local-types.js"

const PR_URL = "https://github.com/example-org/example-repo/pull/7"
const SESSION = "cc:desktop-session"
const OPENED: RecordOpenedPrInput = { adapter: "claude-code", number: 7, url: PR_URL }

function setup(opts: { autoUrgency?: MessageUrgency; delayMs?: number } = {}) {
  const store: SentinelStore = createSentinelStore({ persist: false })
  const fake = createFakeSentinelProvider({ slug: LOCAL_GH_SLUG })
  let creates = 0
  let onCreateStarted: () => void = () => undefined
  const firstCreateStarted = new Promise<void>(resolve => {
    onCreateStarted = resolve
  })
  const provider: SentinelProviderHandle = {
    ...fake,
    slug: fake.slug,
    create: async (...args) => {
      creates++
      onCreateStarted()
      await new Promise(resolve => setTimeout(resolve, opts.delayMs ?? 10))
      return fake.create(...args)
    },
  }
  const resolveProvider = async (slug: string): Promise<SentinelProviderHandle | null> =>
    slug === LOCAL_GH_SLUG ? provider : null
  const linker = createSentinelAutoLinker({
    store,
    resolveProvider,
    autoWatchPrs: async () => true,
    ...(opts.autoUrgency ? { autoWatchUrgency: async () => opts.autoUrgency! } : {}),
    publicUrl: () => undefined,
  })
  const deps: SentinelWatchDeps = {
    store,
    resolveProvider,
    isSessionAlive: () => true,
    publicUrl: () => undefined,
  }
  return { store, linker, deps, created: () => creates, firstCreateStarted }
}

describe("one sentinel per (PR, session) across auto-link and sentinel_watch", () => {
  it("an explicit watch arriving while the auto-link is creating joins the auto-linked sentinel", async () => {
    const { store, linker, deps, created, firstCreateStarted } = setup()

    const link = linker.linkNow(SESSION, OPENED, {})
    await firstCreateStarted // the auto-link's provider create() is in flight
    const watch = await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: SESSION })
    await link

    expect(store.list()).toHaveLength(1)
    expect(created()).toBe(1)
    expect(watch.ok).toBe(true)
    if (!watch.ok) return
    expect(watch.reused).toBe(true)
    expect(watch.sentinel.id).toBe(store.list()[0]!.id)
    expect(store.list()[0]!.spec.label).toBe("auto:pr#7")
  })

  it("an auto-link arriving while an explicit watch is creating joins that watch", async () => {
    const { store, linker, deps, created, firstCreateStarted } = setup()

    const watch = createSentinelWatch(deps, { prUrl: PR_URL, sessionId: SESSION })
    await firstCreateStarted // the explicit watch's provider create() is in flight
    await linker.linkNow(SESSION, OPENED, {})
    const result = await watch

    expect(store.list()).toHaveLength(1)
    expect(created()).toBe(1)
    expect(result.ok && !result.reused).toBe(true)
  })

  it("both paths fired in the same tick still create one sentinel", async () => {
    const { store, linker, deps, created } = setup()

    const [, watch] = await Promise.all([
      linker.linkNow(SESSION, OPENED, {}),
      createSentinelWatch(deps, { prUrl: PR_URL, sessionId: SESSION }),
    ])

    expect(store.list()).toHaveLength(1)
    expect(created()).toBe(1)
    expect(watch.ok && watch.sentinel.id === store.list()[0]!.id).toBe(true)
  })

  it("the auto-link joining an explicit watch keeps the stricter config", async () => {
    const { store, linker, deps } = setup({ autoUrgency: "steer" })

    const watch = await createSentinelWatch(deps, {
      prUrl: PR_URL,
      sessionId: SESSION,
      types: ["github.check_suite.completed"],
      urgency: "next-turn",
      until: "never",
      batchMs: 30_000,
    })
    expect(watch.ok).toBe(true)
    await linker.linkNow(SESSION, OPENED, {})

    const all = store.list()
    expect(all).toHaveLength(1)
    const s = all[0]!
    expect(new Set(s.spec.match[0]!.types)).toEqual(new Set(GITHUB_DEFAULT_PR_TYPES))
    expect(s.spec.target).toMatchObject({ urgency: "steer", batchMs: 30_000 })
    expect(s.spec.until).toEqual({ kind: "never" })
  })

  it("an auto-link with a calmer urgency never lowers the explicit watch's urgency", async () => {
    const { store, linker, deps } = setup({ autoUrgency: "fyi" })

    await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: SESSION, urgency: "interrupt" })
    await linker.linkNow(SESSION, OPENED, {})

    expect(store.list()).toHaveLength(1)
    expect(store.list()[0]!.spec.target).toMatchObject({ urgency: "interrupt" })
  })
})
