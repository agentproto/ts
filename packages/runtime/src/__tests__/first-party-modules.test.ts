/**
 * First-party providers must keep loading once they are bundled into the CLI
 * instead of installed next to it. A bundled package has nothing to resolve
 * by name: `import.meta.resolve` / `import(name)` fail. These tests stand in
 * for that with a package name that is NOT installed anywhere, registered with
 * a static loader, and check every by-name path the registries use: the
 * shared probe cache (sandbox, remote, sentinel, tunnel) and the voice/billing
 * families' `importPackage`.
 */

import { describe, expect, it } from "vitest"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { defineVoiceProvider } from "@agentproto/voice"
import { makeFakeStt } from "@agentproto/voice/testing"

import {
  firstPartyModuleNames,
  guardedLoader,
  hasFirstPartyModule,
  importProviderModule,
  registerFirstPartyModules,
} from "../first-party-modules.js"
import { createProviderProbeCache } from "../provider-probes.js"
import { registerVoiceBillingTools } from "../voice-billing-adapters.js"

const NOT_INSTALLED = "@agentproto/sandbox-bundled-fixture"

describe("first-party module registry", () => {
  it("registers the providers the runtime itself depends on", () => {
    expect(firstPartyModuleNames()).toEqual(
      expect.arrayContaining(["@agentproto/sandbox-computer", "@agentproto/sandbox-e2b"]),
    )
  })

  it("loads a registered package through its static loader, without resolving the name", async () => {
    registerFirstPartyModules({ [NOT_INSTALLED]: async () => ({ marker: "static" }) })
    expect(hasFirstPartyModule(NOT_INSTALLED)).toBe(true)
    await expect(importProviderModule(NOT_INSTALLED)).resolves.toEqual({ marker: "static" })
  })

  it("falls back to a dynamic import for an unregistered (third-party) name", async () => {
    await expect(importProviderModule("@agentproto/definitely-not-a-package-xyz")).rejects.toThrow()
  })
})

describe("shared probe cache with a bundled first-party provider", () => {
  it("does not let the sync preflight drop a registered package it cannot resolve", async () => {
    registerFirstPartyModules({ "@agentproto/sandbox-bundled-probe": async () => ({ computerSandboxProvider: "handle" }) })
    // Default preflight and loader: what the registries get in production.
    const cache = createProviderProbeCache()
    await expect(cache.probe("@agentproto/sandbox-bundled-probe")).resolves.toEqual({
      computerSandboxProvider: "handle",
    })
  })

  it("still reports an unregistered, missing package as not installed", async () => {
    const cache = createProviderProbeCache()
    await expect(cache.probe("@agentproto/sandbox-modal")).resolves.toBeNull()
  })
})

describe("voice registry with a bundled first-party provider", () => {
  it("list_voice_providers shows a registered voice package as loadable", async () => {
    const groq = defineVoiceProvider({
      slug: "groq",
      name: "Groq",
      env: { apiKey: "GROQ_API_KEY" },
      stt: makeFakeStt({ slug: "groq" }),
    })
    // @agentproto/voice-groq is not a dependency of the runtime, so a dynamic
    // import of its name fails here, exactly as it would inside a bundle.
    registerFirstPartyModules({ "@agentproto/voice-groq": async () => ({ default: groq }) })

    type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>
    const tools = new Map<string, Handler>()
    const server = {
      tool: (name: string, _d: string, _s: unknown, handler: Handler) => {
        tools.set(name, handler)
      },
    } as unknown as McpServer

    // No voiceRegistry override: the production registry is built.
    await registerVoiceBillingTools(server)
    const res = await tools.get("list_voice_providers")!({})
    const entries = JSON.parse(res.content[0]!.text) as Array<{
      slug: string
      status: string
      info?: { stages?: string[] }
    }>
    const entry = entries.find((e) => e.slug === "groq")
    // "supported" is the catalog-only status of a package that did not load.
    expect(entry?.status).not.toBe("supported")
    expect(entry?.info?.stages).toEqual(["stt"])
  })
})

describe("one registry across bundled copies of this module", () => {
  it("a registration made through another copy of the module is visible here", async () => {
    // The CLI bundles several standalone runtime subpath files, each with its
    // own copy of first-party-modules.ts. Load a second, independent copy.
    // A query string makes the module loader treat it as a different module.
    const copySpecifier: string = "../first-party-modules.js?copy=2"
    const other = (await import(/* @vite-ignore */ copySpecifier)) as typeof import("../first-party-modules.js")
    expect(other.registerFirstPartyModules).not.toBe(registerFirstPartyModules)
    other.registerFirstPartyModules({ "@agentproto/sandbox-registered-elsewhere": async () => ({ from: "copy-2" }) })
    expect(hasFirstPartyModule("@agentproto/sandbox-registered-elsewhere")).toBe(true)
    await expect(importProviderModule("@agentproto/sandbox-registered-elsewhere")).resolves.toEqual({ from: "copy-2" })
  })
})

describe("guardedLoader (optional dependencies)", () => {
  it("rejects with ERR_MODULE_NOT_FOUND and never imports when the package does not resolve", async () => {
    let imported = false
    const load = guardedLoader("@agentproto/sandbox-optional-absent", async () => {
      imported = true
      return {}
    }, () => false)
    await expect(load()).rejects.toMatchObject({ code: "ERR_MODULE_NOT_FOUND" })
    expect(imported).toBe(false)
  })

  it("imports when the package resolves", async () => {
    const load = guardedLoader("@agentproto/sandbox-optional-present", async () => ({ ok: true }), () => true)
    await expect(load()).resolves.toEqual({ ok: true })
  })

  it("the probe cache turns a guarded miss into 'not installed' (null)", async () => {
    registerFirstPartyModules({
      "@agentproto/sandbox-guarded-miss": guardedLoader("@agentproto/sandbox-guarded-miss", async () => ({}), () => false),
    })
    await expect(createProviderProbeCache().probe("@agentproto/sandbox-guarded-miss")).resolves.toBeNull()
  })

  it("a host's plain registration replaces the runtime's guarded one", async () => {
    registerFirstPartyModules({
      "@agentproto/sandbox-replaced": guardedLoader("@agentproto/sandbox-replaced", async () => ({ from: "guarded" }), () => false),
    })
    registerFirstPartyModules({ "@agentproto/sandbox-replaced": async () => ({ from: "host" }) })
    await expect(importProviderModule("@agentproto/sandbox-replaced")).resolves.toEqual({ from: "host" })
  })
})
