/**
 * `sentinel_watch` asks the provider's `check()` before answering: a watch over
 * a `gh` that is logged out would be listed `active` and never deliver.
 */

import { describe, expect, it } from "vitest"

import { localGhSentinelProvider } from "../sentinel-providers/local-gh.js"
import { createSentinelStore } from "../sentinel-store.js"
import { createSentinelWatch, type SentinelWatchDeps } from "../sentinel-tools.js"

const PR_URL = "https://github.com/example-org/example-repo/pull/42"
const SESSION = "sess_watcher"

function build() {
  const auth = { loggedIn: false }
  const calls: string[][] = []
  const localGh = localGhSentinelProvider({
    gh: async args => {
      calls.push([...args])
      if (!auth.loggedIn) throw new Error("You are not logged into any GitHub hosts.")
      return ""
    },
  })
  const store = createSentinelStore({ persist: false })
  const deps: SentinelWatchDeps = {
    store,
    resolveProvider: async slug => (slug === "local-gh" ? localGh : null),
    isSessionAlive: () => true,
    publicUrl: () => undefined,
  }
  return { auth, calls, store, deps }
}

describe("sentinel_watch with a logged-out gh", () => {
  it("refuses, says `gh auth login` and stores nothing", async () => {
    const { calls, store, deps } = build()

    const result = await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: SESSION })

    expect(result).toMatchObject({ ok: false, error: "provider_not_ready" })
    expect(result.ok === false && result.message).toContain("gh auth login")
    expect(calls).toContainEqual(["auth", "status", "--hostname", "github.com"])
    expect(store.list()).toHaveLength(0)
  })

  it("watches once gh is logged in", async () => {
    const { auth, store, deps } = build()
    auth.loggedIn = true

    await expect(createSentinelWatch(deps, { prUrl: PR_URL, sessionId: SESSION })).resolves.toMatchObject({ ok: true })
    expect(store.list()).toHaveLength(1)
  })

  it("does not answer ok for an existing watch after gh logged out", async () => {
    const { auth, store, deps } = build()
    auth.loggedIn = true
    await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: SESSION })
    auth.loggedIn = false

    const result = await createSentinelWatch(deps, { prUrl: PR_URL, sessionId: SESSION })

    expect(result).toMatchObject({ ok: false, error: "provider_not_ready" })
    expect(store.list()).toHaveLength(1)
  })
})
