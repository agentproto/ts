import { describe, expect, it } from "vitest"
import {
  assertAppId,
  normalizeAppPath,
  parseAppMarkers,
  permanentDeviceAppUrl,
  resolveAppShareLink,
} from "../tunnels/app-links.js"

describe("permanentDeviceAppUrl", () => {
  it("builds the device route with or without a UI sub-path", () => {
    expect(
      permanentDeviceAppUrl({ publicBase: "https://abc.agentproto.cloud", routeId: "abc", appId: "@agentproto/session-chat" }),
    ).toBe("https://abc.agentproto.cloud/d/abc/apps/@agentproto/session-chat/ui")
    expect(
      permanentDeviceAppUrl({
        publicBase: "https://abc.agentproto.cloud/",
        routeId: "abc",
        appId: "retro-emulator",
        path: "i/default/pad?x=y",
      }),
    ).toBe("https://abc.agentproto.cloud/d/abc/apps/retro-emulator/ui/i/default/pad?x=y")
  })

  it("refuses a path that escapes the app UI and an invalid app id", () => {
    expect(() => normalizeAppPath("../../etc/passwd")).toThrow(/outside the app UI/)
    expect(() => normalizeAppPath("https://evil.example/x")).toThrow(/outside the app UI/)
    expect(() => assertAppId("bad id")).toThrow(/invalid app id/)
  })
})

describe("resolveAppShareLink — the one product rule", () => {
  it("prefers the permanent device route whenever a route id and base are known", () => {
    const link = resolveAppShareLink({
      appId: "retro-emulator",
      routeId: "abc",
      publicBase: "https://abc.agentproto.cloud",
      path: "pad",
      tunnelUrl: "https://random.trycloudflare.com",
    })
    expect(link).toEqual({ kind: "device", url: "https://abc.agentproto.cloud/d/abc/apps/retro-emulator/ui/pad" })
  })

  it("falls back to the tunnel only when no device is paired", () => {
    expect(
      resolveAppShareLink({ appId: "x", tunnelUrl: "https://named.example.com/d/x?t=1" }),
    ).toEqual({ kind: "tunnel", url: "https://named.example.com/d/x?t=1" })
  })

  it("reports none with a reason when there is neither", () => {
    expect(resolveAppShareLink({ appId: "x" }).kind).toBe("none")
    // A route id without a public base cannot yield a usable absolute URL.
    const partial = resolveAppShareLink({ appId: "x", routeId: "abc" })
    expect(partial).toEqual({ kind: "none", reason: expect.stringMatching(/public base/) })
  })
})

describe("parseAppMarkers", () => {
  const build = ({ appId, path }: { appId: string; path: string }) =>
    `https://abc.agentproto.cloud/d/abc/apps/${appId}/ui${path ? `/${path}` : ""}`

  it("turns markers into web_app buttons and strips them from the text", () => {
    const out = parseAppMarkers("Open the pad:\n[[app: Pad | retro-emulator | i/default/pad?x=y]]\n", build)
    expect(out.text).toBe("Open the pad:")
    expect(out.buttons).toEqual([
      { label: "Pad", url: "https://abc.agentproto.cloud/d/abc/apps/retro-emulator/ui/i/default/pad?x=y", webApp: true },
    ])
  })

  it("supports several buttons and the two-field form", () => {
    const out = parseAppMarkers("[[app: Screen | retro-emulator]][[app: Pad | retro-emulator | pad]]", build)
    expect(out.text).toBe("")
    expect(out.buttons.map(b => b.label)).toEqual(["Screen", "Pad"])
    expect(out.buttons[0]!.url).toBe("https://abc.agentproto.cloud/d/abc/apps/retro-emulator/ui")
  })

  it("drops a marker whose app cannot be resolved, leaving the rest", () => {
    const out = parseAppMarkers("a [[app: Bad | nope]] b [[app: Ok | retro-emulator]]", () => undefined)
    expect(out.text).toBe("a  b")
    expect(out.buttons).toEqual([])
  })
})
