/**
 * A link-session token minted for either id of a renamed app
 * (`RENAMED_APPS`) is accepted for the other during the transition, and for
 * nothing wider.
 */

import { afterEach, describe, expect, it } from "vitest"
import type { IncomingMessage } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { appLinkToolCallAuth } from "../apps/link-gate.js"
import { mintAppLinkSessionToken, resetAppLinkSigningKeyCacheForTests } from "../apps/link-token.js"

const OLD = "@agentik/session-chat"
const NEW = "@agentproto/session-chat"

describe("appLinkToolCallAuth across a renamed app's ids", () => {
  let dir: string
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    resetAppLinkSigningKeyCacheForTests()
  })

  async function reqFor(appId: string): Promise<{ req: IncomingMessage; keyPath: string }> {
    dir = await mkdtemp(join(tmpdir(), "agentproto-link-gate-renamed-"))
    const keyPath = join(dir, "app_link_hmac")
    const { token } = mintAppLinkSessionToken({ appId, claims: { telegramUserId: "42" }, ttlMs: 60_000, keyPath })
    return { req: { headers: { authorization: `Bearer ${token}` }, url: "/" } as unknown as IncomingMessage, keyPath }
  }

  it("a token for the old id opens the new id, and the other way round", async () => {
    const a = await reqFor(OLD)
    expect(appLinkToolCallAuth(a.req, NEW, a.keyPath)?.appId).toBe(OLD)
    expect(appLinkToolCallAuth(a.req, OLD, a.keyPath)?.appId).toBe(OLD)
    const b = await reqFor(NEW)
    expect(appLinkToolCallAuth(b.req, OLD, b.keyPath)?.appId).toBe(NEW)
    expect(appLinkToolCallAuth(b.req, NEW, b.keyPath)?.appId).toBe(NEW)
  })

  it("nothing wider than those two ids", async () => {
    const a = await reqFor(OLD)
    expect(appLinkToolCallAuth(a.req, "@agentik/other", a.keyPath)).toBeUndefined()
    expect(appLinkToolCallAuth(a.req, "@agentproto/other", a.keyPath)).toBeUndefined()
    const other = await reqFor("@agentik/other")
    expect(appLinkToolCallAuth(other.req, NEW, other.keyPath)).toBeUndefined()
    expect(appLinkToolCallAuth(other.req, OLD, other.keyPath)).toBeUndefined()
  })
})
