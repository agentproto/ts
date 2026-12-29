/**
 * WP3 — sandbox app-serve tests: the pure helpers of
 * `sandbox-app-serve.ts`, the orchestration against a FAKE `BoxToolClient`
 * (no network, no sandbox), and the HTTP body mapper's `appServe` field
 * parsing (`buildSpawnSessionHttpArgs`).
 */

import { describe, expect, it } from "vitest"

import {
  buildServeLaunchScript,
  publicOrigin,
  extractServeError,
  mergeAllowlistForAppServe,
  parseJsonRecordText,
  parseToolJson,
  pollServeReady,
  edgeAccessHeaders,
  buildEntryUrl,
  serveLogPath,
  serveTokenPath,
  startSandboxAppServe,
  BOX_ALLOWLIST_REL,
  type BoxToolClient,
  type SandboxServeHost,
  type ToolTextResult,
} from "../sandbox/app-serve.js"
import { buildSpawnSessionHttpArgs } from "../http/http-server.js"

/** The `sh -c` script of a recorded command_execute call ("" for anything else). */
function launchScript(call: { args: Record<string, string | number | string[]> }): string {
  const argv = call.args.args
  return Array.isArray(argv) ? String(argv[1] ?? "") : ""
}

function textResult(value: object): ToolTextResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] }
}

interface FakeCall {
  name: string
  args: Record<string, string | number | string[]>
}

/** Fake box daemon client — records every call, answers per tool name. */
function makeFakeClient(
  respond: (name: string, args: Record<string, string | number | string[]>) => ToolTextResult,
): BoxToolClient & { calls: FakeCall[] } {
  const calls: FakeCall[] = []
  return {
    calls,
    async callTool(name, args) {
      calls.push({ name, args })
      return respond(name, args)
    },
    async close() {},
  }
}

describe("buildServeLaunchScript", () => {
  it("builds a detached (nohup backgrounded) serve command bound to 0.0.0.0", () => {
    const script = buildServeLaunchScript("/home/user/apps/my-app", 4321)
    expect(script).toContain("nohup agentproto app serve '/home/user/apps/my-app'")
    expect(script).toContain("--host 0.0.0.0")
    expect(script).toContain("--port 4321")
    // Backgrounded: the launcher must not block the command_execute RPC.
    expect(script).toContain("& echo $!")
  })

  it("gives the server an access token file (the URL is public), never the token itself", () => {
    const script = buildServeLaunchScript("/home/user/apps/my-app", 4321)
    expect(script).toContain("--access-token-file '/home/user/apps/my-app/.agentproto/app-serve.token'")
    expect(script).not.toMatch(/--access-token(?!-file)/)
    expect(serveTokenPath("/home/user/apps/my-app/")).toBe("/home/user/apps/my-app/.agentproto/app-serve.token")
  })

  it("declares the public address to the server as AGENTPROTO_PUBLIC_URL (origin only), never as an option", () => {
    const script = buildServeLaunchScript("/home/user/apps/my-app", 4321, "https://3210-x.e2b.app/some/path?q=1")
    expect(script.startsWith("AGENTPROTO_PUBLIC_URL='https://3210-x.e2b.app' nohup agentproto app serve")).toBe(true)
    expect(script).not.toContain("--allow-origin")
    expect(script).not.toContain("/some/path")
  })

  it("quotes the declared origin for sh and drops a value that is not an http(s) origin", () => {
    expect(publicOrigin("https://h.example:8443/x")).toBe("https://h.example:8443")
    expect(publicOrigin("javascript:alert(1)")).toBeUndefined()
    expect(publicOrigin("not a url")).toBeUndefined()
    expect(publicOrigin(undefined)).toBeUndefined()
    expect(buildServeLaunchScript("/d", 1, "ftp://h.example")).not.toContain("AGENTPROTO_PUBLIC_URL")
    expect(buildServeLaunchScript("/d", 1)).not.toContain("AGENTPROTO_PUBLIC_URL")
    // whatever the host looks like, the value stays inside one quoted word
    const script = buildServeLaunchScript("/d", 1, "https://a.example/';touch x;'")
    expect(script).toContain("AGENTPROTO_PUBLIC_URL='https://a.example' nohup")
  })

  it("buildEntryUrl puts the token in ?t= and keeps the path", () => {
    expect(buildEntryUrl("https://3210-x.e2b.app", "tok")).toBe("https://3210-x.e2b.app/?t=tok")
    expect(buildEntryUrl("https://h.example/apps/a/ui", "a b")).toBe("https://h.example/apps/a/ui?t=a+b")
  })

  it("refuses a dir containing a single quote (shell-quoting injection)", () => {
    expect(() => buildServeLaunchScript("/home/user/apps/o'brien", 3210)).toThrow(/single quote/)
  })
})

describe("mergeAllowlistForAppServe", () => {
  it("seeds a minimal allowlist when the file is absent", () => {
    const merged = JSON.parse(mergeAllowlistForAppServe(null))
    expect(merged.version).toBe(1)
    expect(merged.commands).toEqual(["sh", "agentproto"])
  })

  it("preserves existing entries (plain strings and argv-constrained objects)", () => {
    const existing = JSON.stringify({
      version: 1,
      commands: ["git", { command: "gh", args: ["pr", "create"] }],
    })
    const merged = JSON.parse(mergeAllowlistForAppServe(existing))
    expect(merged.commands).toContain("git")
    expect(merged.commands).toContainEqual({ command: "gh", args: ["pr", "create"] })
    for (const required of ["sh", "agentproto"]) {
      expect(merged.commands).toContain(required)
    }
    expect(merged.commands).toHaveLength(4)
  })

  it("is idempotent — no duplicate entries on re-merge", () => {
    const once = mergeAllowlistForAppServe(null)
    const twice = JSON.parse(mergeAllowlistForAppServe(once))
    expect(twice.commands).toEqual(["sh", "agentproto"])
  })
})

describe("parseJsonRecordText / parseToolJson", () => {
  it("parses object payloads and rejects non-objects", () => {
    expect(parseJsonRecordText('{"a":1}')).toEqual({ a: 1 })
    expect(parseJsonRecordText("[1,2]")).toBeUndefined()
    expect(parseJsonRecordText("")).toBeUndefined()
    expect(parseToolJson({ content: [] })).toBeUndefined()
    expect(parseToolJson(textResult({ ok: true }))).toEqual({ ok: true })
  })
})

describe("pollServeReady", () => {
  it("returns true on the first passing probe", async () => {
    const ready = await pollServeReady("https://box.example", {
      probe: async () => true,
      intervalMs: 1,
    })
    expect(ready).toBe(true)
  })

  it("returns false once the window elapses without a pass", async () => {
    const ready = await pollServeReady("https://box.example", {
      probe: async () => false,
      timeoutMs: 10,
      intervalMs: 1,
    })
    expect(ready).toBe(false)
  })
})

describe("serveLogPath / extractServeError", () => {
  it("mirrors the launcher's log redirect path", () => {
    expect(serveLogPath("/home/user/apps/crm-app")).toBe("/home/user/apps/crm-app/.agentproto/app-serve.log")
    expect(serveLogPath("/home/user/apps/crm-app/")).toBe("/home/user/apps/crm-app/.agentproto/app-serve.log")
  })

  it("extracts the last agentproto app serve error line", () => {
    const log =
      "agentproto app: serving /x at http://127.0.0.1:3210/\n" +
      "agentproto app serve: /home/user/apps/crm-app has no UI to serve: the resolved UI root " +
      "'/home/user/apps/crm-app/ui' does not exist. It comes from APP.md frontmatter 'ui.path'.\n"
    const err = extractServeError(log)
    expect(err).toContain("has no UI to serve")
    expect(err).toContain("'ui.path'")
  })

  it("returns undefined for a log without an error line", () => {
    expect(extractServeError("agentproto app: serving /x at http://127.0.0.1:3210/\n")).toBeUndefined()
    expect(extractServeError("")).toBeUndefined()
  })
})

describe("startSandboxAppServe", () => {
  const DIR = "/home/user/apps/crm-app"
  const PUBLIC_URL = "https://3210-sbx.example.e2b.app"

  function fakeHost(overrides?: Partial<SandboxServeHost>): SandboxServeHost {
    return {
      mcpUrl: "https://sbx.example/mcp",
      ports: { 3210: PUBLIC_URL },
      ...overrides,
    }
  }

  function makeServingClient(): BoxToolClient & { calls: FakeCall[] } {
    return makeFakeClient((name, args) => {
      if (name === "app_install") return textResult({ appId: "acme/crm-app", dir: DIR })
      if (name === "command_execute") {
        return textResult({ exitCode: 0, signal: null, stdout: "1234\n", stderr: "" })
      }
      if (name === "file_read" && String(args.path).endsWith("app-serve.token")) {
        return { content: [{ type: "text", text: "tok_secret\n" }] }
      }
      return textResult({ ok: true })
    })
  }

  /** A gate probe for a server that refuses an unauthenticated tool call. */
  const gated = async () => true as boolean | undefined

  it("passes the host authHeaders to the box daemon MCP client", async () => {
    const client = makeServingClient()
    const seen: Array<Record<string, string> | undefined> = []
    let carried: Record<string, string> | undefined
    const result = await startSandboxAppServe(
      fakeHost({ authHeaders: { Authorization: "Bearer daemon-token" } }),
      { dir: DIR, port: 3210 },
      {
        probe: async () => true,
        gateProbe: gated,
        connect: async (_url, headers) => {
          carried = headers
          seen.push(headers)
          return client
        },
      },
    )
    expect(result.ok).toBe(true)
    expect(seen).toHaveLength(1)
    expect(carried).toEqual({ Authorization: "Bearer daemon-token" })
  })

  it("installs the app, seeds the allowlist, launches the detached server, and returns the URL", async () => {
    const client = makeServingClient()
    const result = await startSandboxAppServe(fakeHost(), { dir: DIR, port: 3210 }, {
      probe: async () => true,
      gateProbe: gated,
      connect: async () => client,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.appServe).toEqual({
      appId: "acme/crm-app",
      dir: DIR,
      port: 3210,
      url: PUBLIC_URL,
      entryUrl: `${PUBLIC_URL}/?t=tok_secret`,
      ready: true,
    })

    // 1. The app was installed from the in-box dir.
    const install = client.calls.find(c => c.name === "app_install")
    expect(install?.args).toEqual({ dir: DIR })

    // 2. The allowlist was seeded with the launcher's basenames.
    const write = client.calls.find(c => c.name === "file_write")
    expect(write?.args.path).toBe(BOX_ALLOWLIST_REL)
    const seeded = JSON.parse(String(write?.args.content))
    expect(seeded.commands).toEqual(expect.arrayContaining(["sh", "agentproto"]))

    // 3. The server was launched detached via sh -c on the requested port.
    const execute = client.calls.find(c => c.name === "command_execute" && launchScript(c).includes("nohup"))
    expect(execute?.args.command).toBe("sh")
    const argv = execute?.args.args
    const script = Array.isArray(argv) ? argv[1] : undefined
    expect(script).toEqual(expect.stringContaining("nohup agentproto app serve '/home/user/apps/crm-app'"))
    expect(script).toContain("--port 3210")
    expect(script).toContain("--access-token-file")
    // 3b. The public address the page is reached through is declared to the server (variable, not option).
    expect(script).toContain(`AGENTPROTO_PUBLIC_URL='${new URL(PUBLIC_URL).origin}' nohup`)
    expect(script).not.toContain("--allow-origin")
  })

  it("refuses to launch anything when the box's agentproto has no --access-token-file (old CLI)", async () => {
    const client = makeFakeClient((name, args) => {
      if (name === "app_install") return textResult({ appId: "acme/crm-app", dir: DIR })
      if (name === "command_execute") {
        const script = String(Array.isArray(args.args) ? args.args[1] : "")
        // The capability probe exits 42 on a CLI that runs but lacks the flag.
        return textResult({ exitCode: script.includes("--help") ? 42 : 0, signal: null, stdout: "1234\n", stderr: "" })
      }
      return textResult({ ok: true })
    })
    const result = await startSandboxAppServe(fakeHost(), { dir: DIR, port: 3210 }, {
      probe: async () => true,
      gateProbe: gated,
      connect: async () => client,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toMatch(/does not support `app serve --access-token-file`/)
    expect(client.calls.some(c => c.name === "command_execute" && launchScript(c).includes("nohup"))).toBe(false)
  })

  it("still launches when the capability probe cannot run at all (the later probes decide)", async () => {
    const client = makeFakeClient((name, args) => {
      if (name === "app_install") return textResult({ appId: "acme/crm-app", dir: DIR })
      if (name === "command_execute") {
        const script = String(Array.isArray(args.args) ? args.args[1] : "")
        if (script.includes("--help")) throw new Error("transport down")
        return textResult({ exitCode: 0, signal: null, stdout: "1234\n", stderr: "" })
      }
      return textResult({ ok: true })
    })
    const result = await startSandboxAppServe(fakeHost(), { dir: DIR, port: 3210 }, {
      probe: async () => true,
      gateProbe: async () => false,
      connect: async () => client,
    })
    // Not launched blind: the gate probe still refuses an open server.
    expect(result.ok).toBe(false)
  })

  it("refuses to hand out a URL whose server answers a tool call without a credential, and stops it", async () => {
    const client = makeServingClient()
    const result = await startSandboxAppServe(fakeHost(), { dir: DIR, port: 3210 }, {
      probe: async () => true,
      gateProbe: async () => false,
      connect: async () => client,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toMatch(/without any credential/)
    // The launched pid (1234) was killed.
    const kill = client.calls.filter(c => c.name === "command_execute").at(-1)
    expect(kill?.args.args).toEqual(["-c", "kill 1234"])
  })

  it("fails closed too when the gate cannot be checked (no answer)", async () => {
    const client = makeServingClient()
    const result = await startSandboxAppServe(fakeHost(), { dir: DIR, port: 3210 }, {
      probe: async () => true,
      gateProbe: async () => undefined,
      connect: async () => client,
    })
    expect(result.ok).toBe(false)
  })

  it("probes the gate even when readiness times out: an open answer stops the server, no answer does not", async () => {
    const open = makeServingClient()
    const refused = await startSandboxAppServe(fakeHost(), { dir: DIR, port: 3210 }, {
      probe: async () => false,
      gateProbe: async () => false,
      timeoutMs: 10,
      intervalMs: 1,
      connect: async () => open,
    })
    expect(refused.ok).toBe(false)
    expect(open.calls.filter(c => c.name === "command_execute").at(-1)?.args.args).toEqual(["-c", "kill 1234"])

    const silent = makeServingClient()
    const pending = await startSandboxAppServe(fakeHost(), { dir: DIR, port: 3210 }, {
      probe: async () => false,
      gateProbe: async () => undefined,
      timeoutMs: 10,
      intervalMs: 1,
      connect: async () => silent,
    })
    expect(pending.ok).toBe(true)
    if (pending.ok) {
      expect(pending.appServe.ready).toBe(false)
      expect(pending.appServe.entryUrl).toBeUndefined()
    }
  })

  it("serves without an entryUrl when the token file cannot be read", async () => {
    const client = makeFakeClient((name, args) => {
      if (name === "app_install") return textResult({ appId: "acme/crm-app", dir: DIR })
      if (name === "command_execute") return textResult({ exitCode: 0, signal: null, stdout: "1234\n", stderr: "" })
      if (name === "file_read" && String(args.path).endsWith("app-serve.token")) throw new Error("ENOENT")
      return textResult({ ok: true })
    })
    const result = await startSandboxAppServe(fakeHost(), { dir: DIR, port: 3210 }, {
      probe: async () => true,
      gateProbe: gated,
      connect: async () => client,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.appServe.entryUrl).toBeUndefined()
    expect(result.appServe.url).toBe(PUBLIC_URL)
  })

  it("falls back to expose(port) when the ports map has no entry", async () => {
    const client = makeServingClient()
    let exposedWith: number | undefined
    const host = fakeHost({
      ports: undefined,
      expose: async (port: number) => {
        exposedWith = port
        return { url: "https://lazy.example" }
      },
    })
    const result = await startSandboxAppServe(host, { dir: DIR, port: 4567 }, {
      probe: async () => true,
      gateProbe: gated,
      connect: async () => client,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(exposedWith).toBe(4567)
    expect(result.appServe.url).toBe("https://lazy.example")
    expect(result.appServe.port).toBe(4567)
  })

  it("reports ready:false (still ok) when the server does not answer within the window", async () => {
    const client = makeServingClient()
    const result = await startSandboxAppServe(fakeHost(), { dir: DIR, port: 3210 }, {
      probe: async () => false,
      timeoutMs: 20,
      intervalMs: 1,
      connect: async () => client,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.appServe.ready).toBe(false)
    expect(result.appServe.url).toBe(PUBLIC_URL)
    // No recognizable error in the log → no message is attached.
    expect(result.appServe.message).toBeUndefined()
  })

  it("surfaces the serve log's error text with ready:false when the server died on boot", async () => {
    const ERR_LINE =
      "agentproto app serve: /home/user/apps/crm-app has no UI to serve: the resolved UI root " +
      "'/home/user/apps/crm-app/ui' does not exist. It comes from APP.md frontmatter 'ui.path'."
    const client = makeFakeClient((name, args) => {
      if (name === "app_install") return textResult({ appId: "acme/crm-app", dir: DIR })
      if (name === "command_execute") {
        return textResult({ exitCode: 0, signal: null, stdout: "1234\n", stderr: "" })
      }
      if (name === "file_read" && String(args.path).includes("app-serve.log")) {
        return textResult({ content: ERR_LINE })
      }
      return textResult({ ok: true })
    })
    // The launcher backgrounds app serve, so a non-zero exit never reaches
    // command_execute — the failure is only visible in the log, and the
    // launcher must carry it out on the result.
    const result = await startSandboxAppServe(fakeHost(), { dir: DIR, port: 3210 }, {
      probe: async () => false,
      timeoutMs: 20,
      intervalMs: 1,
      connect: async () => client,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.appServe.ready).toBe(false)
    expect(result.appServe.message).toContain("has no UI to serve")
    expect(result.appServe.message).toContain("'ui.path'")
    const logRead = client.calls.find(c => c.name === "file_read" && String(c.args.path).endsWith("app-serve.log"))
    expect(logRead?.args.path).toBe(serveLogPath(DIR))
  })

  it("fails cleanly when the provider offers neither ports nor expose", async () => {
    const result = await startSandboxAppServe(
      { mcpUrl: "https://sbx.example/mcp" },
      { dir: DIR, port: 3210 },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain("no public URL")
  })

  it("fails cleanly when the box's app_install errors", async () => {
    const client = makeFakeClient(() => {
      throw new Error('box tool "app_install" failed: not an agentproto app')
    })
    const result = await startSandboxAppServe(fakeHost(), { dir: DIR, port: 3210 }, {
      connect: async () => client,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain("not an agentproto app")
  })

  it("fails cleanly when the launcher command exits non-zero", async () => {
    const client = makeFakeClient(name => {
      if (name === "app_install") return textResult({ appId: "acme/crm-app" })
      if (name === "command_execute") {
        return textResult({ exitCode: 127, signal: null, stdout: "", stderr: "sh: agentproto: not found" })
      }
      return textResult({ ok: true })
    })
    const result = await startSandboxAppServe(fakeHost(), { dir: DIR, port: 3210 }, {
      connect: async () => client,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain("agentproto: not found")
  })

  it("fails cleanly when app_install returns no appId", async () => {
    const client = makeFakeClient(() => textResult({ unexpected: true }))
    const result = await startSandboxAppServe(fakeHost(), { dir: DIR, port: 3210 }, {
      connect: async () => client,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain("no appId")
  })
})

describe("buildSpawnSessionHttpArgs — appServe field", () => {
  it("forwards an object appServe with an explicit port", () => {
    const args = buildSpawnSessionHttpArgs(
      { adapter: "mastra-agent", appServe: { dir: "/home/user/apps/a", port: 4000 } },
      "mastra-agent",
    )
    expect(args.appServe).toEqual({ dir: "/home/user/apps/a", port: 4000 })
  })

  it("tolerates a JSON-stringified appServe and defaults the port", () => {
    const args = buildSpawnSessionHttpArgs(
      { adapter: "mastra-agent", appServe: JSON.stringify({ dir: "/home/user/apps/b" }) },
      "mastra-agent",
    )
    expect(args.appServe).toEqual({ dir: "/home/user/apps/b", port: 3210 })
  })

  it("drops an appServe without a dir and an out-of-range port", () => {
    const noDir = buildSpawnSessionHttpArgs(
      { adapter: "mastra-agent", appServe: { port: 4000 } },
      "mastra-agent",
    )
    expect(noDir.appServe).toBeUndefined()
    const badPort = buildSpawnSessionHttpArgs(
      { adapter: "mastra-agent", appServe: { dir: "/x", port: 70000 } },
      "mastra-agent",
    )
    expect(badPort.appServe).toBeUndefined()
  })
})

describe("edgeAccessHeaders", () => {
  it("keeps only the edge traffic header, never the daemon credentials", () => {
    expect(
      edgeAccessHeaders({
        Authorization: "Bearer d",
        Cookie: "c=1",
        "e2b-traffic-access-token": "t",
      }),
    ).toEqual({ "e2b-traffic-access-token": "t" })
    expect(edgeAccessHeaders(undefined)).toEqual({})
  })
})
