/**
 * The exchange that mints a page session, when the host says the approval page decides: it must be bound to the request the
 * link names and to the act the page displayed, before any token exists.
 *
 * The link's own proof (who opened it) is `authorizeAppLink`'s business and is stubbed here; what this file pins is the
 * binding around it: nothing is minted for a request that moved, and the two claims it establishes reach the token.
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { Readable } from "node:stream"
import { beforeEach, describe, expect, it, vi } from "vitest"

const authorizeAppLink = vi.fn()
const verifyAppLinkToken = vi.fn()

vi.mock("../apps/link-auth.js", () => ({ authorizeAppLink: (...args: unknown[]) => authorizeAppLink(...args) }))
vi.mock("../apps/link-token.js", async original => ({
  ...((await original()) as Record<string, unknown>),
  verifyAppLinkToken: (...args: unknown[]) => verifyAppLinkToken(...args),
  // The route reads the minted token back only to describe what the page may do; nothing of that is under test here.
  verifyAppLinkSessionToken: () => ({ ok: false, error: "stub" }),
}))

import { handleAppLinkAuth } from "../http/routes/apps.js"

function request(body: Record<string, unknown>): IncomingMessage {
  const req = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]) as unknown as IncomingMessage
  Object.assign(req, { method: "POST", url: "/apps/@agentproto/session-chat/link/auth", headers: {}, socket: { remoteAddress: "127.0.0.1" } })
  return req
}

function response(): { res: ServerResponse; status: () => number; body: () => Record<string, unknown> } {
  let code = 0
  let text = ""
  const res = {
    writeHead(status: number) {
      code = status
      return res
    },
    getHeader: () => undefined,
    end: (chunk?: string) => {
      text = chunk ?? ""
    },
  }
  return { res: res as unknown as ServerResponse, status: () => code, body: () => JSON.parse(text || "null") as Record<string, unknown> }
}

const creds = { read: async () => ({ token: "1:abc" }) } as never
const REQUEST = { id: "apr_1", payloadHash: "act-shown" }

beforeEach(() => {
  authorizeAppLink.mockReset()
  verifyAppLinkToken.mockReset()
  authorizeAppLink.mockResolvedValue({ ok: true, sessionToken: "tok", exp: 1, appId: "@agentproto/session-chat", telegramUserId: "42", claims: {} })
  verifyAppLinkToken.mockReturnValue({ ok: true, payload: { appId: "@agentproto/session-chat", claims: { approvalId: "apr_1", telegramUserId: "42" } } })
})

describe("the page's exchange", () => {
  it("mints as before when the host does not say the page decides", async () => {
    const out = response()
    await handleAppLinkAuth(request({ linkToken: "link.jwt", initData: "init" }), out.res, "@agentproto/session-chat", creds)
    expect(out.status()).toBe(200)
    expect(authorizeAppLink).toHaveBeenCalledTimes(1)
    expect(authorizeAppLink.mock.calls[0]![0]).not.toHaveProperty("extraClaims")
  })

  it("refuses, and mints nothing, when the page displayed another act than the request's", async () => {
    const out = response()
    await handleAppLinkAuth(
      request({ linkToken: "link.jwt", initData: "init", approvalId: "apr_1", viewedPayloadHash: "another-act" }),
      out.res,
      "@agentproto/session-chat",
      creds,
      undefined,
      undefined,
      undefined,
      undefined,
      { read: () => REQUEST },
    )
    expect(out.status()).toBe(403)
    expect(out.body().error).toBe("act_not_shown")
    expect(authorizeAppLink).not.toHaveBeenCalled()
  })

  it("refuses when the page asks for a request its link does not name", async () => {
    const out = response()
    await handleAppLinkAuth(
      request({ linkToken: "link.jwt", initData: "init", approvalId: "apr_2", viewedPayloadHash: "act-shown" }),
      out.res,
      "@agentproto/session-chat",
      creds,
      undefined,
      undefined,
      undefined,
      undefined,
      { read: () => ({ id: "apr_2", payloadHash: "act-shown" }) },
    )
    expect(out.status()).toBe(403)
    expect(out.body().error).toBe("another_request")
    expect(authorizeAppLink).not.toHaveBeenCalled()
  })

  it("mints the session with the request and the act it displayed", async () => {
    const out = response()
    await handleAppLinkAuth(
      request({ linkToken: "link.jwt", initData: "init", approvalId: "apr_1", viewedPayloadHash: "act-shown" }),
      out.res,
      "@agentproto/session-chat",
      creds,
      undefined,
      undefined,
      undefined,
      undefined,
      { read: () => REQUEST },
    )
    expect(out.status()).toBe(200)
    expect(authorizeAppLink.mock.calls[0]![0]).toMatchObject({ extraClaims: { approvalId: "apr_1", viewedPayloadHash: "act-shown" } })
  })
})
