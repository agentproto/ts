/**
 * The app-UI install-confirmation guard (S6): `app_install` routed through
 * an app panel's tool-call surface (`dispatchAllowlistedAppTool` — the
 * `POST /apps/:appId/tool-call` route + the builtin panels' bridge) requires
 * an explicit two-step confirmation: first call (no `confirm`) answers a
 * preview `{needsConfirmation: true, confirm: <token>, kind, url, …}` and
 * installs NOTHING; only a second call echoing that token (bound to the
 * payload by fingerprint) reaches `dispatchTool`. A direct MCP/CLI call
 * (the registered `server.tool("app_install")` handler) is unaffected —
 * unit-guarded here by exercising only the guard + dispatcher layer, never
 * the MCP registration.
 */

import { createHash } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import {
  appInstallConfirmationClass,
  buildAppInstallPreview,
  performBuiltinPanelToolCall,
  performAppToolCall,
} from "../tools.js"
import { appInstallInputSchema } from "../remote-install.js"
import { homedir } from "node:os"
import { join } from "node:path"
import { createAppRegistry, type AppRegistry } from "../registry.js"
import { initDataRoot } from "../data-markers.js"

const STORE_UI_TOOLS = [
  "app_catalog",
  "app_list",
  "app_install",
  "app_resync",
  "app_updates",
  "app_uninstall",
  "app_status",
] as const

describe("appInstallConfirmationClass / buildAppInstallPreview", () => {
  it("a fresh remote install (no confirm) classifies unconfirmed", () => {
    expect(appInstallConfirmationClass({ url: "https://x.test/repo.git" })).toEqual({
      confirmed: false,
    })
  })

  it("a non-install payload (dir/file/empty) is out of the guard's scope", () => {
    expect(appInstallConfirmationClass({ dir: "/tmp/app" })).toBeUndefined()
    expect(appInstallConfirmationClass({ file: "/tmp/x.agentapp" })).toBeUndefined()
    expect(appInstallConfirmationClass({})).toBeUndefined()
  })

  it("the preview echoes the EXACT fields the second call must repeat", () => {
    const preview = buildAppInstallPreview({ url: "https://x.test/app.agentapp", sha256: "abc123x" })
    expect(preview.needsConfirmation).toBe(true)
    expect(preview.kind).toBe("agentapp")
    expect(preview.sha256).toBe("abc123x")
    expect(preview.runsBuildCommand).toBe(false)

    const git = buildAppInstallPreview({
      url: "https://x.test/repo.git",
      ref: "v1",
      subdir: "apps/x",
      sha: "deadbeef",
      allowBuild: true,
    })
    expect(git.kind).toBe("git")
    expect(git.sha).toBe("deadbeef")
    expect(git.ref).toBe("v1")
    expect(git.subdir).toBe("apps/x")
    expect(git.runsBuildCommand).toBe(true)
  })

  it("the preview carries the shared install notice and source before confirmation", () => {
    const preview = buildAppInstallPreview({ url: "https://x.test/app.agentapp", sha256: "abc123x" })
    expect(preview.notice).toBe("This app runs programs on this computer with your permissions. Install it only if you trust where it comes from.")
    expect(preview.sourceLabel).toContain("declared, not verified")
    expect(preview.sourceLabel).toContain("https://x.test/app.agentapp")
    expect(preview.sourceLabel).toContain("package")

    const git = buildAppInstallPreview({ url: "https://x.test/repo.git", sha: "deadbeef" })
    expect(git.notice).toBe(preview.notice)
    expect(git.sourceLabel).toContain("git address")
    expect(git.sourceLabel).toContain("https://x.test/repo.git")
  })

  it("the confirm value is a server-issued nonce — a payload hash computed OFF the server is refused", () => {
    const payload = { url: "https://x.test/repo.git", sha: "deadbeef" }
    // What a blind CSRF caller could derive: the OLD deterministic token was
    // exactly sha256(canonicalJson(payload)); forge it without any preview
    // call and try to confirm with it.
    const forged = createHash("sha256")
      .update(JSON.stringify(["agentproto-app-install-confirm-v1", payload.url, "git", null, payload.sha, null, null, false]))
      .digest("hex")
      .slice(0, 32)
    expect(appInstallConfirmationClass({ ...payload, confirm: forged })).toEqual({ confirmed: false })
    // A preview's nonce is not derivable from the payload at all.
    const preview = buildAppInstallPreview({ ...payload, confirm: undefined } as Record<string, unknown>)
    expect(preview.confirm).not.toBe(forged)
    expect(appInstallConfirmationClass({ ...payload, confirm: preview.confirm })).toEqual({ confirmed: true })
  })

  it("the nonce binds the payload — echoing it proceeds, replaying it on a DIFFERENT payload re-previews", () => {
    const payload = { url: "https://x.test/repo.git", sha: "deadbeef" }
    const preview = buildAppInstallPreview(payload)
    expect(appInstallConfirmationClass({ ...payload, confirm: preview.confirm })).toEqual({
      confirmed: true,
    })
    // Same token re-presented (or against any other payload) — the nonce is
    // single-use, it was consumed by the confirming call.
    expect(appInstallConfirmationClass({ ...payload, confirm: preview.confirm })).toEqual({ confirmed: false })
    expect(appInstallConfirmationClass({ url: "https://x.test/other.git", sha: "fedcba", confirm: preview.confirm })).toEqual(
      { confirmed: false },
    )
  })

  it("a MODIFIED payload presenting a live nonce is refused (and the nonce burned)", () => {
    const payload = { url: "https://x.test/repo.git", sha: "deadbeef" }
    const preview = buildAppInstallPreview(payload)
    expect(appInstallConfirmationClass({ ...payload, sha: "fedcba", confirm: preview.confirm })).toEqual({
      confirmed: false,
    })
    // The mismatching attempt still consumed the nonce — the unmodified
    // payload confirming right after shows a preview again, never installs.
    expect(appInstallConfirmationClass({ ...payload, confirm: preview.confirm })).toEqual({ confirmed: false })
  })

  it("an expired nonce is refused (5-minute TTL, injectable clock via fake timers)", () => {
    vi.useFakeTimers()
    try {
      const payload = { url: "https://x.test/repo.git", sha: "deadbeef" }
      const preview = buildAppInstallPreview(payload)
      expect(appInstallConfirmationClass({ ...payload, confirm: preview.confirm })).toEqual({ confirmed: true })
      vi.advanceTimersByTime(5 * 60 * 1000 + 1)
      const preview2 = buildAppInstallPreview(payload)
      vi.advanceTimersByTime(5 * 60 * 1000 + 1)
      expect(appInstallConfirmationClass({ ...payload, confirm: preview2.confirm })).toEqual({ confirmed: false })
    } finally {
      vi.useRealTimers()
    }
  })
})

/** A store allowlist slide — performBuiltinPanelToolCall against the real
 *  panel's own allowlist, the exact chain the POST route runs for it. */
function storeRegistry(): AppRegistry {
  const appRegistry = createAppRegistry()
  appRegistry.upsertApp({
    appId: "@agentproto/store",
    dir: "/nonexistent",
    agents: [],
    workflows: [],
    unvalidatedAgentTools: [],
  })
  return appRegistry
}

describe("appInstallInputSchema with a catalog source (no local state)", () => {
  it("accepts a published entry's source as is: descriptors are dropped, install fields kept", () => {
    const parsed = appInstallInputSchema.safeParse({
      kind: "agentapp",
      url: "https://x.test/app-1.0.0.agentapp",
      sha256: "abc123x",
      version: "1.0.0",
      size: 518086,
    })
    expect(parsed.success).toBe(true)
    expect(parsed.data).toEqual({ url: "https://x.test/app-1.0.0.agentapp", sha256: "abc123x" })
  })

  it("still refuses a misspelled pin or a dir-only key next to a url", () => {
    expect(appInstallInputSchema.safeParse({ url: "https://x.test/a.git", shaa: "deadbeef" }).success).toBe(false)
    expect(appInstallInputSchema.safeParse({ url: "https://x.test/a.git", repoint: true }).success).toBe(false)
  })

  it("still refuses a mixed source (dir + url)", () => {
    expect(appInstallInputSchema.safeParse({ dir: "/a", url: "https://x.test/a.agentapp" }).success).toBe(false)
  })
})

describe("panel-path install guard (dispatchAllowlistedAppTool)", () => {
  const payload = { url: "https://x.test/repo.git", sha: "deadbeef" }

  it("first call returns a needsConfirmation preview with a FRESH server nonce and dispatches NOTHING", async () => {
    const dispatchTool = vi.fn(async () => [])
    const first = await performBuiltinPanelToolCall(
      STORE_UI_TOOLS,
      { appId: "@agentproto/store", tool: "app_install", args: payload },
      { dispatchTool },
    )
    const body = JSON.parse((first as { content: { text: string }[] }).content[0]!.text)
    expect(body.needsConfirmation).toBe(true)
    expect(typeof body.confirm).toBe("string")
    expect(body.confirm).toMatch(/^[a-f0-9]{32}$/)
    expect(body.url).toBe("https://x.test/repo.git")
    expect(body.sha).toBe("deadbeef")
    expect(body.runsBuildCommand).toBe(false)
    expect(dispatchTool).not.toHaveBeenCalled()

    // A nonce issued for a DIFFERENT payload can't confirm THIS one (blind
    // substitute) — fresh preview again, and this preview's nonce is burned.
    const foreign = buildAppInstallPreview({ url: "https://x.test/other.git", sha: "fedcba" })
    const rejected = await performBuiltinPanelToolCall(
      STORE_UI_TOOLS,
      { appId: "@agentproto/store", tool: "app_install", args: { ...payload, confirm: foreign.confirm } },
      { dispatchTool },
    )
    expect(dispatchTool).not.toHaveBeenCalled()
    expect(JSON.parse((rejected as { content: { text: string }[] }).content[0]!.text).needsConfirmation).toBe(true)
  })

  it("second call with the preview's confirm token dispatches app_install with the nonce STRIPPED (strict schema)", async () => {
    const dispatchTool = vi.fn(async (_tool: string, _args: Record<string, unknown>) => ({ installed: true }))
    const first = await performBuiltinPanelToolCall(
      STORE_UI_TOOLS,
      { appId: "@agentproto/store", tool: "app_install", args: payload },
      { dispatchTool },
    )
    const preview = JSON.parse((first as { content: { text: string }[] }).content[0]!.text)
    const result = await performBuiltinPanelToolCall(
      STORE_UI_TOOLS,
      { appId: "@agentproto/store", tool: "app_install", args: { ...payload, confirm: preview.confirm } },
      { dispatchTool },
    )
    expect(dispatchTool).toHaveBeenCalledWith("app_install", payload)
    expect(appInstallInputSchema.safeParse(dispatchTool.mock.calls[0]![1]).success).toBe(true)
    const body = JSON.parse((result as { content: { text: string }[] }).content[0]!.text)
    expect(body).toEqual({ installed: true })
  })

  it("a catalog source's descriptors (kind/version/size) are not forwarded to the strict app_install schema", async () => {
    const dispatchTool = vi.fn(async (_tool: string, _args: Record<string, unknown>) => ({ installed: true }))
    const source = {
      kind: "agentapp",
      url: "https://x.test/app-1.0.0.agentapp",
      sha256: "abc123x",
      version: "1.0.0",
      size: 518086,
    }
    const first = await performBuiltinPanelToolCall(
      STORE_UI_TOOLS,
      { appId: "@agentproto/store", tool: "app_install", args: source },
      { dispatchTool },
    )
    const preview = JSON.parse((first as { content: { text: string }[] }).content[0]!.text)
    await performBuiltinPanelToolCall(
      STORE_UI_TOOLS,
      { appId: "@agentproto/store", tool: "app_install", args: { ...source, confirm: preview.confirm } },
      { dispatchTool },
    )
    expect(dispatchTool).toHaveBeenCalledWith("app_install", { url: source.url, sha256: source.sha256 })
    expect(appInstallInputSchema.safeParse(dispatchTool.mock.calls[0]![1]).success).toBe(true)
  })

  it("an installed-app UI panel's tool-call path gets the SAME guard (performAppToolCall)", async () => {
    // AIP-53 markers: the record carries no dataDir, so it resolves on the
    // data plan's default root; initialize it so the availability guard
    // lets the panel bridge through to the install guard under test.
    initDataRoot(join(homedir(), ".agentproto", "app-data"))
    const sys = storeRegistry()
    sys.upsertApp({
      appId: "@some/panel",
      dir: "/nonexistent",
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: "/x.html", tools: ["app_install"] },
    })
    const dispatchTool = vi.fn(async () => [])
    const result = await performAppToolCall(
      sys,
      { appId: "@some/panel", tool: "app_install", args: payload },
      { dispatchTool },
    )
    const body = JSON.parse((result as { content: { text: string }[] }).content[0]!.text)
    expect(body.needsConfirmation).toBe(true)
    expect(dispatchTool).not.toHaveBeenCalled()
  })
})

describe("panel-path guard for app_install_plan_apply", () => {
  const PLAN_UI_TOOLS = [...STORE_UI_TOOLS, "app_install_plan", "app_install_plan_apply"] as const
  const text = (r: unknown): any => JSON.parse((r as { content: { text: string }[] }).content[0]!.text)

  it("the Store, confirmed with the nonce of this plan, dispatches the plan with the nonce stripped", async () => {
    const dispatchTool = vi.fn(async (_tool: string, _args: Record<string, unknown>) => ({ installed: [] }))
    const first = text(
      await performBuiltinPanelToolCall(PLAN_UI_TOOLS, { appId: "@agentproto/store", tool: "app_install_plan_apply", args: { planToken: "plan-a" } }, { dispatchTool }),
    )
    expect(first).toMatchObject({ needsConfirmation: true, kind: "plan", planToken: "plan-a", runsBuildCommand: false })
    expect(first.confirm).toMatch(/^[a-f0-9]{32}$/)
    expect(dispatchTool).not.toHaveBeenCalled()
    const second = await performBuiltinPanelToolCall(
      PLAN_UI_TOOLS,
      { appId: "@agentproto/store", tool: "app_install_plan_apply", args: { planToken: "plan-a", confirm: first.confirm } },
      { dispatchTool },
    )
    expect(dispatchTool).toHaveBeenCalledWith("app_install_plan_apply", { planToken: "plan-a" })
    expect(text(second)).toEqual({ installed: [] })
  })

  it("a call without confirmation, or with the confirmation of ANOTHER plan, only answers a preview", async () => {
    const dispatchTool = vi.fn(async () => [])
    const other = text(
      await performBuiltinPanelToolCall(PLAN_UI_TOOLS, { appId: "@agentproto/store", tool: "app_install_plan_apply", args: { planToken: "plan-b" } }, { dispatchTool }),
    )
    const swapped = text(
      await performBuiltinPanelToolCall(
        PLAN_UI_TOOLS,
        { appId: "@agentproto/store", tool: "app_install_plan_apply", args: { planToken: "plan-c", confirm: other.confirm } },
        { dispatchTool },
      ),
    )
    expect(swapped.needsConfirmation).toBe(true)
    // The nonce was burned by that attempt: it cannot confirm plan-b any more.
    const replay = text(
      await performBuiltinPanelToolCall(
        PLAN_UI_TOOLS,
        { appId: "@agentproto/store", tool: "app_install_plan_apply", args: { planToken: "plan-b", confirm: other.confirm } },
        { dispatchTool },
      ),
    )
    expect(replay.needsConfirmation).toBe(true)
    expect(dispatchTool).not.toHaveBeenCalled()
  })

  it("a nonce issued for an app_install payload does not confirm a plan, and the other way round", async () => {
    const dispatchTool = vi.fn(async () => [])
    const install = buildAppInstallPreview({ url: "https://x.test/repo.git", sha: "deadbeef" })
    const crossed = text(
      await performBuiltinPanelToolCall(
        PLAN_UI_TOOLS,
        { appId: "@agentproto/store", tool: "app_install_plan_apply", args: { planToken: "plan-d", confirm: install.confirm } },
        { dispatchTool },
      ),
    )
    expect(crossed.needsConfirmation).toBe(true)
    expect(dispatchTool).not.toHaveBeenCalled()
  })

  it("an installed app's UI that lists the tool gets no install without the confirmation", async () => {
    initDataRoot(join(homedir(), ".agentproto", "app-data"))
    const sys = storeRegistry()
    sys.upsertApp({
      appId: "@some/panel",
      dir: "/nonexistent",
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
      ui: { path: "/x.html", tools: ["app_install_plan", "app_install_plan_apply"] },
    })
    const dispatchTool = vi.fn(async () => [])
    const result = text(await performAppToolCall(sys, { appId: "@some/panel", tool: "app_install_plan_apply", args: { planToken: "plan-e" } }, { dispatchTool }))
    expect(result.needsConfirmation).toBe(true)
    expect(dispatchTool).not.toHaveBeenCalled()
  })
})
