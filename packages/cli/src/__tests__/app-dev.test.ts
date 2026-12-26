/**
 * Tests for `agentproto app dev` (`../app-dev.ts`): arg validation (missing
 * ui/ dev project, bad --port), the bridge-only HTTP server's routing/CORS
 * contract (tested directly against `bindBridgeServer` with a fake daemon
 * client — no live daemon), and a full `runAppDev` run against a fixture
 * `ui/` dev script that exits immediately, verifying the bridge URL is
 * reported and threaded into the child's env. Every bound HTTP server is
 * closed before its test returns, so no port outlives its test.
 */

import { describe, it, expect, afterEach, vi } from "vitest"

import { mkdir, mkdtemp, rm, writeFile, readFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { request as httpRequest } from "node:http"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { runAppDev, bindBridgeServer } from "../app-dev.js"
import { TOOL_CALL_PATH } from "../app-serve.js"

const tmpRoots: string[] = []

afterEach(async () => {
  for (const p of tmpRoots) await rm(p, { recursive: true, force: true })
  tmpRoots.length = 0
  vi.restoreAllMocks()
})

async function mktmp(prefix = "app-dev-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tmpRoots.push(dir)
  return dir
}

function captureStdout(): string[] {
  const writes: string[] = []
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    writes.push(String(chunk))
    return true
  })
  return writes
}

function captureStderr(): string[] {
  const writes: string[] = []
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    writes.push(String(chunk))
    return true
  })
  return writes
}

async function writeUiPackage(
  appDir: string,
  scripts: Record<string, string>,
): Promise<void> {
  await mkdir(join(appDir, "ui"), { recursive: true })
  await writeFile(
    join(appDir, "ui", "package.json"),
    JSON.stringify({ name: "ui", scripts }),
    "utf8",
  )
}

async function writeAppMdWithUIPort(appDir: string, port: number): Promise<void> {
  await mkdir(join(appDir, ".agentproto"), { recursive: true })
  await writeFile(
    join(appDir, ".agentproto", "APP.md"),
    `---\nschema: app/v1\nui:\n  path: .agentproto/ui/index.html\n  port: ${port}\n---\n`,
    "utf8",
  )
}

/** A fake dev script (plain node file, not `-e`) that records its own argv. */
async function writeArgvRecordingDevScript(appDir: string, marker: string): Promise<void> {
  const scriptPath = join(appDir, "record-argv.mjs")
  await writeFile(
    scriptPath,
    `import { writeFileSync } from "node:fs"\n` +
      `writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)))\n`,
    "utf8",
  )
  await writeUiPackage(appDir, { dev: `node ${JSON.stringify(scriptPath)}` })
}

/** A raw request, so the test sets Origin and Host like a browser would. */
function rawRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: { connection: "close", ...headers } }, res => {
      res.resume()
      res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, headers: res.headers }))
    })
    req.on("error", rejectPromise)
    req.end(body)
  })
}

// ── bindBridgeServer: HTTP plumbing, no live daemon ────────────────────────

describe("bindBridgeServer", () => {
  it("forwards POST /__agentproto/tool-call through the client (no Origin: a script, no CORS header)", async () => {
    const fakeClient = {
      callTool: (params: { name: string; arguments?: unknown }) =>
        Promise.resolve({ content: [{ type: "text", text: `ran ${params.name}` }] }),
    }
    const getClient = () => Promise.resolve(fakeClient as unknown as Client)
    const bridge = await bindBridgeServer(0, getClient)
    try {
      const res = await fetch(`http://127.0.0.1:${bridge.port}${TOOL_CALL_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "some_tool", args: {} }),
      })
      expect(res.status).toBe(200)
      expect(res.headers.get("access-control-allow-origin")).toBeNull()
      const body = await res.json()
      expect(body).toEqual({ content: [{ type: "text", text: "ran some_tool" }] })
    } finally {
      await bridge.close()
    }
  })

  it("answers the preflight of a loopback page with its own origin and 204", async () => {
    const getClient = () => Promise.reject(new Error("unused"))
    const bridge = await bindBridgeServer(0, getClient)
    try {
      const r = await rawRequest(bridge.port, "OPTIONS", TOOL_CALL_PATH, { origin: "http://localhost:5173" })
      expect(r.status).toBe(204)
      expect(r.headers["access-control-allow-origin"]).toBe("http://localhost:5173")
      expect(String(r.headers["access-control-allow-methods"])).toContain("POST")
    } finally {
      await bridge.close()
    }
  })

  it("accepts the Vite page (a loopback origin) and refuses any other origin, null included, without calling a tool", async () => {
    let calls = 0
    const getClient = () => {
      calls += 1
      return Promise.resolve({
        callTool: () => Promise.resolve({ content: [{ type: "text", text: "ran" }] }),
      } as unknown as Client)
    }
    const bridge = await bindBridgeServer(0, getClient)
    const body = JSON.stringify({ name: "some_tool", args: {} })
    try {
      const ok = await rawRequest(bridge.port, "POST", TOOL_CALL_PATH, { origin: "http://localhost:5173", "content-type": "application/json" }, body)
      expect(ok.status).toBe(200)
      expect(ok.headers["access-control-allow-origin"]).toBe("http://localhost:5173")
      expect(calls).toBe(1)
      for (const origin of ["https://evil.example", "null", "file://", "http://127.0.0.1.evil.example"]) {
        const r = await rawRequest(bridge.port, "POST", TOOL_CALL_PATH, { origin, "content-type": "application/json" }, body)
        expect(r.status, origin).toBe(403)
        expect(r.headers["access-control-allow-origin"], origin).toBeUndefined()
        const pre = await rawRequest(bridge.port, "OPTIONS", TOOL_CALL_PATH, { origin })
        expect(pre.status, origin).toBe(403)
      }
      const rebind = await rawRequest(bridge.port, "POST", TOOL_CALL_PATH, { host: "evil.example", origin: "http://evil.example", "content-type": "application/json" }, body)
      expect(rebind.status).toBe(403)
      expect(calls).toBe(1)
    } finally {
      await bridge.close()
    }
  })

  it("an origin declared with --allow-origin (Vite opened by a network name) is accepted, with its Host", async () => {
    let calls = 0
    const getClient = () => {
      calls += 1
      return Promise.resolve({ callTool: () => Promise.resolve({ content: [] }) } as unknown as Client)
    }
    const bridge = await bindBridgeServer(0, getClient, { listenHost: "127.0.0.1", allowOrigins: ["http://192.168.1.20:5173"] })
    try {
      const r = await rawRequest(
        bridge.port,
        "POST",
        TOOL_CALL_PATH,
        { host: "192.168.1.20:5173", origin: "http://192.168.1.20:5173", "content-type": "application/json" },
        JSON.stringify({ name: "some_tool" }),
      )
      expect(r.status).toBe(200)
      expect(calls).toBe(1)
    } finally {
      await bridge.close()
    }
  })

  it("404s any other path", async () => {
    const getClient = () => Promise.reject(new Error("unused"))
    const bridge = await bindBridgeServer(0, getClient)
    try {
      const res = await fetch(`http://127.0.0.1:${bridge.port}/nope`)
      expect(res.status).toBe(404)
    } finally {
      await bridge.close()
    }
  })
})

// ── runAppDev: arg validation + full spawn/teardown flow ───────────────────

describe("runAppDev", () => {
  it("returns 2 when <appDir> is omitted", async () => {
    expect(await runAppDev([])).toBe(2)
  })

  it("returns 2 when appDir has no ui/package.json", async () => {
    const appDir = await mktmp()
    const stderr = captureStderr()
    expect(await runAppDev([appDir])).toBe(2)
    expect(stderr.join("")).toContain("app serve")
  })

  it("returns 2 when ui/package.json has no scripts.dev", async () => {
    const appDir = await mktmp()
    await writeUiPackage(appDir, { build: "vite build" })
    const stderr = captureStderr()
    expect(await runAppDev([appDir])).toBe(2)
    expect(stderr.join("")).toContain("scripts.dev")
  })

  it("returns 2 for an out-of-range --port", async () => {
    const appDir = await mktmp()
    await writeUiPackage(appDir, { dev: "vite" })
    const stderr = captureStderr()
    expect(await runAppDev([appDir, "--port", "99999"])).toBe(2)
    expect(stderr.join("")).toContain("invalid --port")
  })

  it("starts the bridge, spawns the ui dev script with AGENTPROTO_BRIDGE_URL, and exits with its code", async () => {
    const appDir = await mktmp()
    const marker = join(appDir, "bridge-url-seen.txt")
    await writeUiPackage(appDir, {
      dev:
        `node -e "require('fs').writeFileSync('${marker}', process.env.AGENTPROTO_BRIDGE_URL || ''); process.exit(5)"`,
    })

    const writes = captureStdout()
    const code = await runAppDev([appDir, "--json"])
    expect(code).toBe(5)

    const printed = JSON.parse(writes.join(""))
    expect(printed.appDir).toBe(appDir)
    expect(printed.bridgeUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

    const seen = await readFile(marker, "utf8")
    expect(seen).toBe(printed.bridgeUrl)
  })

  it("appends the declared ui.port hint when APP.md declares one and no viteArgs are passed", async () => {
    const appDir = await mktmp()
    const marker = join(appDir, "argv-seen.json")
    await writeArgvRecordingDevScript(appDir, marker)
    await writeAppMdWithUIPort(appDir, 8123)

    captureStdout()
    const code = await runAppDev([appDir])
    expect(code).toBe(0)

    const argv = JSON.parse(await readFile(marker, "utf8"))
    expect(argv).toEqual(["--", "--port", "8123"])
  })

  it("does not append the ui.port hint when explicit viteArgs are passed", async () => {
    const appDir = await mktmp()
    const marker = join(appDir, "argv-seen.json")
    await writeArgvRecordingDevScript(appDir, marker)
    await writeAppMdWithUIPort(appDir, 8123)

    captureStdout()
    const code = await runAppDev([appDir, "--", "--host", "0.0.0.0"])
    expect(code).toBe(0)

    const argv = JSON.parse(await readFile(marker, "utf8"))
    expect(argv).toEqual(["--", "--host", "0.0.0.0"])
  })

  it("leaves dev args unchanged when no ui.port is declared", async () => {
    const appDir = await mktmp()
    const marker = join(appDir, "argv-seen.json")
    await writeArgvRecordingDevScript(appDir, marker)

    captureStdout()
    const code = await runAppDev([appDir])
    expect(code).toBe(0)

    const argv = JSON.parse(await readFile(marker, "utf8"))
    expect(argv).toEqual([])
  })
})
