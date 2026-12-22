/**
 * A link-session token carrying a `browserSessionId` claim reads the
 * screencast routes of THAT browser session (the chrome-live instance the
 * browser tools address), and nothing else. One predicate
 * (`appLinkSessionReadAuth`) backs both the tunnel gate and the route's
 * sessions-token skip, so this table is the single place the rule is pinned.
 */

import { afterEach, describe, expect, it } from "vitest"
import type { IncomingMessage } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { appLinkSessionReadAuth, appLinkTunnelBypass } from "../link-gate.js"
import { mintAppLinkSessionToken, resetAppLinkSigningKeyCacheForTests } from "../link-token.js"

const APP_ID = "@agentik/session-chat"
const SCREENCAST_SPELLINGS = ["screencast", "screencast.jpg", "screencast.mjpg"]

describe("link read gate: browserSessionId claim", () => {
  let dir: string
  let keyPath: string

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    resetAppLinkSigningKeyCacheForTests()
  })

  async function setup(claims: Record<string, string>): Promise<IncomingMessage> {
    dir = await mkdtemp(join(tmpdir(), "agentproto-link-gate-bs-"))
    keyPath = join(dir, "app_link_hmac")
    const { token } = mintAppLinkSessionToken({ appId: APP_ID, claims: { telegramUserId: "42", ...claims }, ttlMs: 60_000, keyPath })
    return { headers: { authorization: `Bearer ${token}` }, url: "/", socket: { remoteAddress: "203.0.113.7" } } as unknown as IncomingMessage
  }

  it("grants the three screencast spellings of the named browser session, GET only", async () => {
    const req = await setup({ browserSessionId: "sess_b1" })
    for (const s of SCREENCAST_SPELLINGS) {
      expect(appLinkSessionReadAuth(req, `/sessions/sess_b1/${s}`, "GET", keyPath)?.appId).toBe(APP_ID)
      expect(appLinkTunnelBypass(req, `/sessions/sess_b1/${s}`, "GET", keyPath)).toBe(true)
      expect(appLinkSessionReadAuth(req, `/sessions/sess_b1/${s}`, "POST", keyPath)).toBeUndefined()
      expect(appLinkTunnelBypass(req, `/sessions/sess_b1/${s}`, "POST", keyPath)).toBe(false)
    }
  })

  it("refuses another browser session, every other /sessions read, and unknown spellings", async () => {
    const req = await setup({ browserSessionId: "sess_b1" })
    for (const s of SCREENCAST_SPELLINGS) {
      expect(appLinkSessionReadAuth(req, `/sessions/sess_b2/${s}`, "GET", keyPath)).toBeUndefined()
    }
    for (const p of [
      "/sessions/sess_b1",
      "/sessions/sess_b1/events",
      "/sessions/sess_b1/events/stream",
      "/sessions/sess_b1/capabilities",
      "/sessions/sess_b1/stream",
      "/sessions/sess_b1/screencast.png",
      "/sessions/sess_b1/screencast/extra",
    ]) {
      expect(appLinkSessionReadAuth(req, p, "GET", keyPath), p).toBeUndefined()
      expect(appLinkTunnelBypass(req, p, "GET", keyPath), p).toBe(false)
    }
  })

  it("does not unlock the non-screencast reads of a session named only through browserSessionId, even when sessionId differs", async () => {
    const req = await setup({ sessionId: "sess_a1", browserSessionId: "sess_b1" })
    expect(appLinkSessionReadAuth(req, "/sessions/sess_b1/events", "GET", keyPath)).toBeUndefined()
    expect(appLinkSessionReadAuth(req, "/sessions/sess_b1", "GET", keyPath)).toBeUndefined()
    expect(appLinkSessionReadAuth(req, "/sessions/sess_b1/screencast.jpg", "GET", keyPath)).toBeDefined()
  })

  it("keeps every existing read of the own sessionId when both claims are present", async () => {
    const req = await setup({ sessionId: "sess_a1", browserSessionId: "sess_b1" })
    for (const s of ["", "/events", "/events/stream", "/capabilities", "/screencast", "/screencast.jpg", "/screencast.mjpg"]) {
      expect(appLinkSessionReadAuth(req, `/sessions/sess_a1${s}`, "GET", keyPath), s).toBeDefined()
    }
    expect(appLinkSessionReadAuth(req, "/sessions/sess_a2/events", "GET", keyPath)).toBeUndefined()
    expect(appLinkSessionReadAuth(req, "/sessions/sess_a2/screencast.jpg", "GET", keyPath)).toBeUndefined()
  })

  it("a token without the claim reads no foreign screencast", async () => {
    const req = await setup({ approvalId: "a1" })
    for (const s of SCREENCAST_SPELLINGS) {
      expect(appLinkSessionReadAuth(req, `/sessions/sess_b1/${s}`, "GET", keyPath)).toBeUndefined()
    }
  })

  it("grants the live relay pair to either claim, GET for both and HEAD for the replay only", async () => {
    const claimSets: Record<string, string>[] = [{ sessionId: "sess_a1" }, { browserSessionId: "sess_a1" }]
    for (const claims of claimSets) {
      const req = await setup(claims)
      const live = "/sessions/sess_a1/live.mjpeg"
      const replay = "/sessions/sess_a1/live/live_x1/replay.mp4"
      expect(appLinkSessionReadAuth(req, live, "GET", keyPath)).toBeDefined()
      expect(appLinkTunnelBypass(req, live, "GET", keyPath)).toBe(true)
      expect(appLinkSessionReadAuth(req, replay, "GET", keyPath)).toBeDefined()
      expect(appLinkSessionReadAuth(req, replay, "HEAD", keyPath)).toBeDefined()
      expect(appLinkTunnelBypass(req, replay, "HEAD", keyPath)).toBe(true)
      expect(appLinkSessionReadAuth(req, live, "HEAD", keyPath)).toBeUndefined()
      expect(appLinkSessionReadAuth(req, live, "POST", keyPath)).toBeUndefined()
      expect(appLinkSessionReadAuth(req, replay, "POST", keyPath)).toBeUndefined()
      expect(appLinkSessionReadAuth(req, "/sessions/sess_a1/screencast.jpg", "HEAD", keyPath)).toBeUndefined()
      for (const p of [
        "/sessions/sess_a2/live.mjpeg",
        "/sessions/sess_a2/live/live_x1/replay.mp4",
        "/sessions/sess_a1/live",
        "/sessions/sess_a1/live/replay.mp4",
        "/sessions/sess_a1/live/a/b/replay.mp4",
      ]) {
        expect(appLinkSessionReadAuth(req, p, "GET", keyPath), p).toBeUndefined()
        expect(appLinkTunnelBypass(req, p, "GET", keyPath), p).toBe(false)
      }
      resetAppLinkSigningKeyCacheForTests()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("grants the browser list and its recorded pixels to either claim, GET for all and HEAD for the recording only", async () => {
    const claimSets: Record<string, string>[] = [{ sessionId: "sess_a1" }, { browserSessionId: "sess_a1" }]
    for (const claims of claimSets) {
      const req = await setup(claims)
      const paths = [
        "/sessions/sess_a1/browsers",
        "/sessions/sess_a1/browsers/brow_1/thumbnail.jpg",
        "/sessions/sess_a1/browsers/brow_1/recording.mp4",
      ]
      for (const p of paths) {
        expect(appLinkSessionReadAuth(req, p, "GET", keyPath), p).toBeDefined()
        expect(appLinkTunnelBypass(req, p, "GET", keyPath), p).toBe(true)
        expect(appLinkSessionReadAuth(req, p, "POST", keyPath), p).toBeUndefined()
        expect(appLinkTunnelBypass(req, p, "POST", keyPath), p).toBe(false)
        if (!p.endsWith("/recording.mp4")) {
          expect(appLinkSessionReadAuth(req, p, "HEAD", keyPath), p).toBeUndefined()
          expect(appLinkTunnelBypass(req, p, "HEAD", keyPath), p).toBe(false)
        }
      }
      const recording = "/sessions/sess_a1/browsers/brow_1/recording.mp4"
      expect(appLinkSessionReadAuth(req, recording, "HEAD", keyPath)).toBeDefined()
      expect(appLinkTunnelBypass(req, recording, "HEAD", keyPath)).toBe(true)
      for (const p of [
        "/sessions/sess_a2/browsers",
        "/sessions/sess_a2/browsers/brow_1/thumbnail.jpg",
        "/sessions/sess_a2/browsers/brow_1/recording.mp4",
        "/sessions/sess_a1/browsers/",
        "/sessions/sess_a1/browsers/brow_1",
        "/sessions/sess_a1/browsers/brow_1/thumbnail.png",
        "/sessions/sess_a1/browsers/brow_1/thumbnail.jpg/extra",
        "/sessions/sess_a1/browsers/brow_1/recording.mp4/extra",
        "/sessions/sess_a1/browsers/brow_1/recording.MP4",
      ]) {
        expect(appLinkSessionReadAuth(req, p, "GET", keyPath), p).toBeUndefined()
        expect(appLinkTunnelBypass(req, p, "GET", keyPath), p).toBe(false)
      }
      expect(appLinkSessionReadAuth(req, "/sessions/sess_a2/browsers/brow_1/recording.mp4", "HEAD", keyPath)).toBeUndefined()
      resetAppLinkSigningKeyCacheForTests()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("a token without the claim reads no foreign browser list or recorded pixels", async () => {
    const req = await setup({ approvalId: "a1" })
    for (const p of [
      "/sessions/sess_b1/browsers",
      "/sessions/sess_b1/browsers/brow_1/thumbnail.jpg",
      "/sessions/sess_b1/browsers/brow_1/recording.mp4",
    ]) {
      expect(appLinkSessionReadAuth(req, p, "GET", keyPath), p).toBeUndefined()
      expect(appLinkSessionReadAuth(req, p, "HEAD", keyPath), p).toBeUndefined()
    }
  })

  it("grants the PR list to the sessionId claim only, GET only", async () => {
    const own = await setup({ sessionId: "sess_a1" })
    expect(appLinkSessionReadAuth(own, "/sessions/sess_a1/prs", "GET", keyPath)?.appId).toBe(APP_ID)
    expect(appLinkTunnelBypass(own, "/sessions/sess_a1/prs", "GET", keyPath)).toBe(true)
    expect(appLinkSessionReadAuth(own, "/sessions/sess_a1/prs", "POST", keyPath)).toBeUndefined()
    expect(appLinkTunnelBypass(own, "/sessions/sess_a1/prs", "POST", keyPath)).toBe(false)
    expect(appLinkSessionReadAuth(own, "/sessions/sess_a1/prs", "HEAD", keyPath)).toBeUndefined()
    for (const p of [
      "/sessions/sess_a2/prs",
      "/sessions/sess_a1/prs/",
      "/sessions/sess_a1/prs/extra",
    ]) {
      expect(appLinkSessionReadAuth(own, p, "GET", keyPath), p).toBeUndefined()
      expect(appLinkTunnelBypass(own, p, "GET", keyPath), p).toBe(false)
    }
    resetAppLinkSigningKeyCacheForTests()
    await rm(dir, { recursive: true, force: true })

    const browser = await setup({ browserSessionId: "sess_b1" })
    expect(appLinkSessionReadAuth(browser, "/sessions/sess_b1/prs", "GET", keyPath)).toBeUndefined()
    expect(appLinkTunnelBypass(browser, "/sessions/sess_b1/prs", "GET", keyPath)).toBe(false)
  })
})
