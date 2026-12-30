/**
 * The automatic watch on a session's PR is kept when `gh` is logged out, but it
 * is not listed `active`: it says `awaiting_login` until `gh` is logged in,
 * then turns active by itself.
 */

import { describe, expect, it, vi } from "vitest"

import { createSentinelAutoLinker } from "../sentinel-autolink.js"
import { selectSentinels } from "../sentinel-list.js"
import { localGhSentinelProvider } from "../sentinel-providers/local-gh.js"
import { webhookSentinelProvider } from "../sentinel-providers/webhook.js"
import { createSentinelRuntime } from "../sentinel-runtime.js"
import { createSentinelStore } from "../sentinel-store.js"
import { sentinelView } from "../sentinel-tools.js"

const PR_URL = "https://github.com/example-org/example-repo/pull/42"
const SESSION = "sess_watcher"

/** A `gh` with a good or missing github.com login, and a stale one elsewhere. */
function fakeGh(auth: { loggedIn: boolean }) {
  return async (args: readonly string[]) => {
    if (args[0] === "auth") {
      const scoped = args.join(" ").includes("--hostname github.com")
      if (!auth.loggedIn || !scoped) throw new Error("not logged in")
      return ""
    }
    throw new Error("HTTP 401: Bad credentials")
  }
}

async function autoLinked() {
  const auth = { loggedIn: false }
  const localGh = localGhSentinelProvider({ gh: fakeGh(auth) })
  const resolveProvider = async (slug: string) => (slug === "local-gh" ? localGh : null)
  const store = createSentinelStore({ persist: false })
  const linker = createSentinelAutoLinker({ store, resolveProvider, autoWatchPrs: async () => true })
  linker.onOpenedPr(SESSION, { url: PR_URL, number: 42, adapter: "claude-code" }, {})
  await vi.waitFor(() => expect(store.list()).toHaveLength(1))
  const runtime = createSentinelRuntime({
    store,
    registry: { list: () => [], get: () => undefined } as never,
    resolveProvider,
    isSessionAlive: () => true,
    restartSession: async id => id,
  })
  return { auth, store, runtime }
}

describe("an auto-watched PR with a logged-out gh", () => {
  it("is listed awaiting_login with the command to run, not active", async () => {
    const { store } = await autoLinked()

    const view = sentinelView(store.list()[0]!)

    expect(view.status).toBe("awaiting_login")
    expect(view.lastError).toContain("gh auth login")
    expect(selectSentinels(store.list(), { status: ["active"] }).total).toBe(0)
    expect(selectSentinels(store.list(), { status: ["awaiting_login"] }).total).toBe(1)
  })

  it("turns active by itself once gh is logged in", async () => {
    const { auth, store, runtime } = await autoLinked()

    await runtime.pollOnce()
    expect(sentinelView(store.list()[0]!).status).toBe("awaiting_login")

    auth.loggedIn = true
    await runtime.pollOnce()

    expect(sentinelView(store.list()[0]!).status).toBe("active")
  })
})

describe("webhook check()", () => {
  it("is not refused by a stale login on another host", async () => {
    await expect(webhookSentinelProvider({ gh: fakeGh({ loggedIn: true }) }).check()).resolves.toBe(true)
  })
})
