/**
 * Where a phone opens the approval page, decided by ROLE.
 *
 * The regression this file pins: an address written by hand (`approvals.uiBaseUrl`) can name an app the phone cannot reach
 * at all — the approvals panel is served on its own origin, from this machine only — and a card built from it offers a
 * button to nothing. Deciding by role cannot: either an app plays the role and a phone has a way in, or the caller is told
 * why not and shows no button.
 */

import { describe, expect, it } from "vitest"
import { approvalPageAddress } from "../apps/approval-page-address.js"

const PANEL = "@agentproto/approvals"
const CHAT = "@agentproto/session-chat"
const OWN_ORIGIN = [PANEL]

describe("approvalPageAddress", () => {
  it("names the page of the app that plays the role, on the permanent device route", () => {
    const address = approvalPageAddress({
      appId: CHAT,
      ownOriginApps: OWN_ORIGIN,
      publicBase: "https://daemon.example",
      routeId: "route-1",
    })
    expect(address).toEqual({
      ok: true,
      appId: CHAT,
      url: "https://daemon.example/d/route-1/apps/@agentproto/session-chat/ui",
      via: "device",
    })
  })

  it("falls back to a public tunnel link when no device is paired", () => {
    const address = approvalPageAddress({
      appId: CHAT,
      ownOriginApps: OWN_ORIGIN,
      tunnelUrl: "https://edge.example.com",
    })
    expect(address.ok).toBe(true)
    expect(address.ok && address.via).toBe("tunnel")
    expect(address.ok && address.url).toBe("https://edge.example.com")
  })

  it("refuses a quick tunnel, by the same rule the product uses for links", () => {
    // `links/rule.ts` refuses `*.trycloudflare.com` (and a sandbox's raw port address): a name that changes on every
    // relaunch is not an address a card can point at.
    for (const tunnelUrl of ["https://calm-otter.trycloudflare.com", "https://3000-invented.e2b.app", "https://44000-wide-fox.trycloudflare.com"]) {
      expect(approvalPageAddress({ appId: CHAT, ownOriginApps: OWN_ORIGIN, tunnelUrl }), tunnelUrl).toMatchObject({
        ok: false,
        reason: "unusable_address",
      })
    }
  })

  it("refuses an address that names this machine or its local network", () => {
    // The defect this pins: every one of these used to come back `ok: true`, which is a button that leads nowhere for
    // someone holding a phone.
    const local = [
      "http://127.0.0.1:7777",
      "https://127.0.0.1",
      "http://localhost:7777",
      "https://localhost",
      "https://[::1]",
      "https://192.168.1.4",
      "https://mac.local",
      "https://daemon.internal",
    ]
    for (const tunnelUrl of local) {
      expect(approvalPageAddress({ appId: CHAT, ownOriginApps: OWN_ORIGIN, tunnelUrl }), tunnelUrl).toMatchObject({
        ok: false,
        reason: "unusable_address",
      })
    }
    // The same names as the daemon's public base, with a perfect route id: still no address a phone can open.
    for (const publicBase of ["https://127.0.0.1", "https://localhost", "https://mac.local"]) {
      expect(approvalPageAddress({ appId: CHAT, ownOriginApps: OWN_ORIGIN, publicBase, routeId: "route-1" }), publicBase).toMatchObject({
        ok: false,
        reason: "unusable_address",
      })
    }
  })

  it("refuses a public base that carries a query, which would swallow the page path", () => {
    expect(
      approvalPageAddress({ appId: CHAT, ownOriginApps: OWN_ORIGIN, publicBase: "https://daemon.example/?x=1", routeId: "route-1" }),
    ).toMatchObject({ ok: false, reason: "unusable_address" })
  })

  it("refuses an app served on its own origin, even when a perfect device route is right there", () => {
    const address = approvalPageAddress({
      appId: PANEL,
      ownOriginApps: OWN_ORIGIN,
      publicBase: "https://daemon.example",
      routeId: "route-1",
      tunnelUrl: "https://calm-otter.trycloudflare.com",
    })
    expect(address.ok).toBe(false)
    expect(!address.ok && address.reason).toBe("own_origin_only")
    expect(!address.ok && address.detail).toContain(PANEL)
  })

  it("compares the role's app id the way the isolation table does", () => {
    const address = approvalPageAddress({
      appId: "  @AgentProto/Approvals ",
      ownOriginApps: OWN_ORIGIN,
      publicBase: "https://daemon.example",
      routeId: "route-1",
    })
    expect(!address.ok && address.reason).toBe("own_origin_only")
  })

  it("refuses with the shared rule's own reason when there is no way in", () => {
    const address = approvalPageAddress({ appId: CHAT, ownOriginApps: OWN_ORIGIN })
    expect(address.ok).toBe(false)
    expect(!address.ok && address.reason).toBe("no_phone_address")
    expect(!address.ok && address.detail).toContain("no paired device")
  })

  it("refuses a device route whose daemon public base is missing rather than guessing one", () => {
    const address = approvalPageAddress({ appId: CHAT, ownOriginApps: OWN_ORIGIN, routeId: "route-1" })
    expect(!address.ok && address.reason).toBe("no_phone_address")
    expect(!address.ok && address.detail).toContain("public base")
  })

  it("refuses when no app plays the role, and does not throw on an empty id", () => {
    expect(approvalPageAddress({ appId: undefined, ownOriginApps: OWN_ORIGIN })).toMatchObject({
      ok: false,
      reason: "no_app",
    })
    expect(approvalPageAddress({ appId: "   ", ownOriginApps: OWN_ORIGIN })).toMatchObject({
      ok: false,
      reason: "no_app",
    })
  })

  it("refuses an app id that cannot be a segment of the page route", () => {
    const address = approvalPageAddress({
      appId: "@agentproto/session chat",
      ownOriginApps: OWN_ORIGIN,
      tunnelUrl: "https://edge.example.com",
    })
    expect(!address.ok && address.reason).toBe("unusable_address")
  })

  it("refuses an address that is not http(s), or that carries credentials", () => {
    expect(
      approvalPageAddress({ appId: CHAT, ownOriginApps: OWN_ORIGIN, tunnelUrl: "ftp://edge.example.com" }),
    ).toMatchObject({ ok: false, reason: "unusable_address" })
    expect(
      approvalPageAddress({
        appId: CHAT,
        ownOriginApps: OWN_ORIGIN,
        tunnelUrl: "https://user:secret@edge.example.com",
      }),
    ).toMatchObject({ ok: false, reason: "unusable_address" })
    expect(
      approvalPageAddress({ appId: CHAT, ownOriginApps: OWN_ORIGIN, tunnelUrl: "https://edge.example.com/#x" }),
    ).toMatchObject({ ok: false, reason: "unusable_address" })
  })

  it("returns the page address only, never a request's id: the caller names the approval", () => {
    const address = approvalPageAddress({
      appId: CHAT,
      ownOriginApps: OWN_ORIGIN,
      publicBase: "https://daemon.example",
      routeId: "route-1",
    })
    expect(address.ok && address.url).not.toContain("approval=")
    expect(address.ok && address.url).not.toContain("?")
  })

  it("refuses an address that carries a query or a fragment, so nothing here has to strip one", () => {
    for (const tunnelUrl of ["https://edge.example.com/?guard=abc", "https://edge.example.com/#top", "https://edge.example.com:8443"]) {
      expect(approvalPageAddress({ appId: CHAT, ownOriginApps: OWN_ORIGIN, tunnelUrl }), tunnelUrl).toMatchObject({
        ok: false,
        reason: "unusable_address",
      })
    }
  })
})
