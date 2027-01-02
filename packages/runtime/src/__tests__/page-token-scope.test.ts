/**
 * What a card's page session opens: one act to read, that act to decide, and nothing else.
 *
 * The same signing key mints every app session, so the difference has to be read from the token. A page's session carries the
 * marker this file pins: with it, an app's tool route and an app's own data see no session at all, while the two approval routes
 * the page exists for still see exactly one request.
 */

import type { IncomingMessage } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { appLinkApprovalRequest, appLinkToolCallAuth, presentsAppLinkSession } from "../apps/link-gate.js"
import { mintAppLinkSessionToken, PAGE_ONLY_CLAIM, PAGE_ONLY_VALUE, resetAppLinkSigningKeyCacheForTests } from "../apps/link-token.js"

const APP = "@agentproto/session-chat"

function requestWith(token: string): IncomingMessage {
  return { method: "GET", url: "/", headers: { authorization: `Bearer ${token}` } } as unknown as IncomingMessage
}

describe("a page's session", () => {
  let dir: string
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    resetAppLinkSigningKeyCacheForTests()
  })

  async function minted(pageOnly: boolean) {
    dir = await mkdtemp(join(tmpdir(), "agentproto-page-token-"))
    const keyPath = join(dir, "app_link_hmac")
    const { token } = mintAppLinkSessionToken({
      appId: APP,
      claims: {
        telegramUserId: "42",
        approvalId: "apr_1",
        ...(pageOnly ? { [PAGE_ONLY_CLAIM]: PAGE_ONLY_VALUE } : {}),
      },
      ttlMs: 60_000,
      keyPath,
    })
    return { token, keyPath }
  }

  it("opens the two approval routes it was minted for", async () => {
    const { token, keyPath } = await minted(true)
    const read = appLinkApprovalRequest(requestWith(token), "/approvals/apr_1", "GET", keyPath)
    const decide = appLinkApprovalRequest(requestWith(token), "/approvals/apr_1/decision/telegram", "POST", keyPath)

    expect(read?.action).toBe("read")
    expect(decide?.action).toBe("decide")
    expect(read?.actorId).toBe("42")
  })

  it("opens no app tool route", async () => {
    const { token, keyPath } = await minted(true)
    expect(appLinkToolCallAuth(requestWith(token), APP, keyPath)).toBeUndefined()
  })

  it("still counts as a link session when a route must refuse a non-operator credential", async () => {
    const { token, keyPath } = await minted(true)
    expect(presentsAppLinkSession(requestWith(token), keyPath)).toBe(true)
  })

  it("changes nothing for an ordinary session of the same app", async () => {
    const { token, keyPath } = await minted(false)
    expect(appLinkToolCallAuth(requestWith(token), APP, keyPath)?.appId).toBe(APP)
    expect(appLinkApprovalRequest(requestWith(token), "/approvals/apr_1", "GET", keyPath)?.action).toBe("read")
  })
})
