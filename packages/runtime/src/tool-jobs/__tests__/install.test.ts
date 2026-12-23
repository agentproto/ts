import { describe, expect, it } from "vitest"

import { resolveDetach } from "../detach-config.js"
import { rememberExposedTarget } from "../exposed-targets.js"
import { cachedSettings, configTargetOf, isUpstreamCallOf, redactJobArgs } from "../install.js"

describe("configTargetOf", () => {
  it("derives the imported and the app target of a call", () => {
    expect(configTargetOf("mcp_imported_call", { alias: "crm", toolName: "export" })).toBe("crm/export")
    expect(configTargetOf("app_tool_call", { appId: "books", tool: "post-entry" })).toBe("app:books/post-entry")
    rememberExposedTarget("books_post", "app:books/post")
    expect(configTargetOf("books_post", {})).toBe("app:books/post")
    expect(configTargetOf("command_execute", { command: "ls" })).toBeUndefined()
  })
})

describe("resolveDetach configTargetId", () => {
  const base = { targetId: "agentproto/mcp_imported_call", tool: "mcp_imported_call", callerSessionId: "s" }
  it("matches an `<alias>/*` config key, which beats the built-in", () => {
    const config = { "crm/*": { mode: "never" as const } }
    expect(resolveDetach({ ...base, config, configTargetId: "crm/export" })).toMatchObject({ mode: "never", layer: "config" })
    expect(resolveDetach({ ...base, config })).toMatchObject({ mode: "auto", layer: "builtin" })
  })
  it("falls back to the native key, and the floor ignores the config target", () => {
    const config = { "agentproto/mcp_imported_call": { mode: "never" as const } }
    expect(resolveDetach({ ...base, config, configTargetId: "crm/export" })).toMatchObject({ mode: "never", layer: "config" })
    const floor = resolveDetach({
      targetId: "agentproto/tool_job_get",
      tool: "tool_job_get",
      callerSessionId: "s",
      config: { "agentproto/tool_job_get": { mode: "always" } },
    })
    expect(floor).toMatchObject({ mode: "never", layer: "floor" })
  })
})

describe("resolveDetach on an exposed app tool", () => {
  const base = { targetId: "agentproto/books_post", tool: "books_post", callerSessionId: "s", configTargetId: "app:books/post" }
  it("the `app:*` built-in applies, and an `app:<id>/<tool>` config key beats it", () => {
    expect(resolveDetach(base)).toMatchObject({ mode: "auto", layer: "builtin" })
    expect(resolveDetach({ ...base, config: { "app:books/*": { mode: "never" } } })).toMatchObject({ mode: "never", layer: "config" })
    expect(resolveDetach({ ...base, targetId: "agentproto/books_post", configTargetId: undefined })).toMatchObject({ layer: "host" })
  })
})

describe("cachedSettings", () => {
  it("returns the last value at once, refreshes in the background once per ttl", async () => {
    let t = 0
    let loads = 0
    const c = cachedSettings(async () => ({ hostDefault: { mode: "auto" as const, afterMs: ++loads } }), 1000, () => t)
    expect(c.get()).toBeUndefined()
    await c.refresh()
    expect(c.get()?.hostDefault?.afterMs).toBe(1)
    t = 999
    c.get()
    expect(loads).toBe(1)
    t = 1000
    c.get()
    await c.refresh()
    expect(loads).toBe(2)
    expect(c.get()?.hostDefault?.afterMs).toBe(2)
  })
  it("a hung read never blocks get(), and does not start a second read", async () => {
    let loads = 0
    const c = cachedSettings(() => {
      loads++
      return new Promise<never>(() => {})
    }, 0)
    expect(c.get()).toBeUndefined()
    expect(c.get()).toBeUndefined()
    expect(loads).toBe(1)
  })
  it("a failed read keeps the previous value", async () => {
    let fail = false
    const c = cachedSettings(async () => {
      if (fail) throw new Error("boom")
      return { hostDefault: { mode: "auto" as const } }
    }, 0)
    await c.refresh()
    fail = true
    await c.refresh()
    expect(c.get()?.hostDefault?.mode).toBe("auto")
  })
})

describe("redactJobArgs: agent_start", () => {
  it("keeps identity fields only, replaces the prompt by a length, and names the rest", () => {
    const out = redactJobArgs("agent_start", {
      harness: "claude-code",
      cwd: "/work/repo",
      label: "w",
      wait: true,
      prompt: "FAKE-PROMPT",
      promptAppend: "FAKE-APPEND",
      mcpServers: [{ name: "m", env: { DATABASE_URL: "FAKE-ENV" }, headers: { "X-Id": "FAKE-HEADER" } }],
      options: { a: "FAKE-OPTION" },
      notifyUrl: "https://example.invalid/FAKE-URL",
      hooks: { onStart: "FAKE-HOOK" },
      futureField: "FAKE-FUTURE",
    })
    const text = JSON.stringify(out)
    for (const fake of ["FAKE-PROMPT", "FAKE-APPEND", "FAKE-ENV", "FAKE-HEADER", "FAKE-OPTION", "FAKE-URL", "FAKE-HOOK", "FAKE-FUTURE"]) expect(text).not.toContain(fake)
    expect(out).toMatchObject({ harness: "claude-code", cwd: "/work/repo", label: "w", wait: true, prompt: "[11 characters, not stored]", promptAppend: "[11 characters, not stored]" })
    expect(out.omitted).toEqual(["mcpServers", "options", "notifyUrl", "hooks", "futureField"])
  })

  it("never keeps these fields, they appear by name only", () => {
    const names = ["auth", "notifyUrl", "remoteParent", "credentialRelay", "route", "mcpServers", "hooks", "sandbox", "preflight", "options", "operatorDigest"]
    const out = redactJobArgs("agent_start", { harness: "h", ...Object.fromEntries(names.map(n => [n, { a: "FAKE-" + n }])) })
    expect(JSON.stringify(out)).not.toContain("FAKE-")
    expect(out.omitted).toEqual(names)
    expect(Object.keys(out).sort()).toEqual(["harness", "omitted"])
  })

  it("scrubs a token shape inside a kept string, and does not keep a non-scalar kept name", () => {
    const out = redactJobArgs("agent_start", { label: "x ghp_abcdefghijklmnop", model: { nested: "FAKE-MODEL" } })
    expect(JSON.stringify(out)).not.toContain("ghp_abcdefghijklmnop")
    expect(JSON.stringify(out)).not.toContain("FAKE-MODEL")
    expect(out.omitted).toEqual(["model"])
  })
})

describe("redactJobArgs: depth", () => {
  it("replaces an object or array nested deeper than 6 levels by a marker, for any tool", () => {
    const deep = { a: { b: { c: { d: { e: { f: { g: { innocent: "FAKE-DEEP" } } } } } } } }
    for (const tool of ["mcp_imported_call", "app_tool_call", "other_tool"]) {
      const out = JSON.stringify(redactJobArgs(tool, { x: deep, arr: [[[[[[[["FAKE-ARR"]]]]]]]] }))
      expect(out).not.toContain("FAKE-DEEP")
      expect(out).not.toContain("FAKE-ARR")
      expect(out).toContain("[nested too deep, not stored]")
    }
    expect(redactJobArgs("t", { a: { b: { c: 1 } } })).toEqual({ a: { b: { c: 1 } } })
  })
})

describe("redactJobArgs", () => {
  it("stores command_execute's args and stdin as length markers, keeps the command", () => {
    const out = redactJobArgs("command_execute", {
      command: "curl",
      args: ["-H", "Authorization: Bearer abcdefghijklmnop", "https://x"],
      stdin: "password=hunter2",
      cwd: "/w",
    })
    expect(out).toEqual({ command: "curl", cwd: "/w", args: "[3 arguments, not stored]", stdin: "[16 characters, not stored]" })
    expect(JSON.stringify(out)).not.toMatch(/Bearer|hunter2/)
  })
  it("scrubs secret-looking keys and values for every tool", () => {
    const out = redactJobArgs("mcp_imported_call", {
      alias: "crm",
      args: { api_key: "k", note: "use Bearer abcdefghijklmnop please", token_url: "x", nested: { text: "ghp_abcdefghijklmnop1234" } },
    }) as { args: Record<string, any> }
    expect(out.args.api_key).toBe("[redacted]")
    expect(out.args.token_url).toBe("[redacted]")
    expect(out.args.note).toBe("use [redacted] please")
    expect(out.args.nested.text).toBe("[redacted]")
  })
})

describe("isUpstreamCallOf", () => {
  it("is true for an exposed app tool backed by an imported tool, false for a local one", () => {
    rememberExposedTarget("crmapp_export", "app:crmapp/imported:crm/export")
    rememberExposedTarget("crmapp_local", "app:crmapp/make-report")
    expect(isUpstreamCallOf("crmapp_export", {})).toBe(true)
    expect(isUpstreamCallOf("crmapp_local", {})).toBe(false)
    expect(isUpstreamCallOf("mcp_imported_call", { alias: "crm", toolName: "x" })).toBe(true)
    expect(isUpstreamCallOf("command_execute", { command: "ls" })).toBe(false)
  })
})
