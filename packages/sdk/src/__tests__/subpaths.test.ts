/**
 * Each SDK subpath exposes the builders it promises, from source. The built
 * package (bundled @agentproto/*, inlined types) is checked by
 * scripts/check-bundle-externals.mjs, which fails if dist/ still imports an
 * internal package.
 */
import { describe, expect, it } from "vitest"

describe("@agentproto/sdk subpaths", () => {
  it("/tool: defineTool, ToolError", async () => {
    const m = await import("../tool.js")
    expect(typeof m.defineTool).toBe("function")
    expect(new m.ToolError({ code: "timeout", message: "t" }).code).toBe("timeout")
  })

  it("/driver: defineDriver, implementTool", async () => {
    const m = await import("../driver.js")
    expect(typeof m.defineDriver).toBe("function")
    expect(typeof m.implementTool).toBe("function")
  })

  it("/app, /agent, /workflow: defineApp, defineAgent, defineWorkflow", async () => {
    expect(typeof (await import("../app.js")).defineApp).toBe("function")
    expect(typeof (await import("../agent.js")).defineAgent).toBe("function")
    expect(typeof (await import("../workflow.js")).defineWorkflow).toBe("function")
  })

  it("/adapter: defineHarness and the provider-kit family helpers", async () => {
    const m = await import("../adapter.js")
    expect(typeof m.defineHarness).toBe("function")
    expect(typeof m.makeProviderFamily).toBe("function")
    expect(typeof m.discoverAdapterPackages).toBe("function")
  })

  it("/client: the app bridge client", async () => {
    const m = await import("../client.js")
    expect(Object.keys(m).length).toBeGreaterThan(0)
  })

  it("/embed/browser: defineBrowser, ensureBrowserProcess, the consent ledger", async () => {
    const m = await import("../embed/browser.js")
    expect(typeof m.defineBrowser).toBe("function")
    expect(typeof m.ensureBrowserProcess).toBe("function")
    expect(typeof m.createConsentLedger).toBe("function")
  })

  it("/embed/workflow and /embed/pairing load", async () => {
    expect(Object.keys(await import("../embed/workflow.js")).length).toBeGreaterThan(0)
    expect(Object.keys(await import("../embed/pairing.js")).length).toBeGreaterThan(0)
  })
})

describe("@agentproto/sdk package shape", () => {
  it("package.json exports names exactly the subpaths entries.mjs builds", async () => {
    const { ENTRIES } = await import("../../entries.mjs")
    const { readFile } = await import("node:fs/promises")
    const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as {
      exports: Record<string, unknown>
    }
    const exported = Object.keys(pkg.exports).filter((k) => k !== "./package.json")
    expect(exported.sort()).toEqual(Object.keys(ENTRIES).map((k) => `./${k}`).sort())
    for (const [key, target] of Object.entries(pkg.exports)) {
      if (key === "./package.json") continue
      const sub = key.slice(2)
      expect(target).toEqual({ types: `./dist/${sub}.d.ts`, import: `./dist/${sub}.mjs`, default: `./dist/${sub}.mjs` })
    }
  })

  it("has no root export: every import names a subpath", async () => {
    const { readFile } = await import("node:fs/promises")
    const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as {
      exports: Record<string, unknown>
    }
    expect(pkg.exports["."]).toBeUndefined()
  })
})
