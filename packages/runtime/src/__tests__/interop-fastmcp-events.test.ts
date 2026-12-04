/**
 * Cross-implementation check of the MCP Events extension: a FastMCP server (Python, `fastmcp[events]`) read by a raw
 * 2026-07-28 JSON-RPC client written for this repo (`scripts/interop/fastmcp-events/probe.mjs`): list, poll, stream,
 * cursor handed between modes, reopening a stream from its cursor.
 *
 * Optional: skipped unless FASTMCP_EVENTS_PYTHON points at a Python with `fastmcp_events` installed.
 * See scripts/interop/fastmcp-events/README.md.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { createServer } from "node:net"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const python = process.env.FASTMCP_EVENTS_PYTHON
const dir = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../scripts/interop/fastmcp-events")
const available = !!python && spawnSync(python, ["-c", "import fastmcp_events"], { stdio: "ignore" }).status === 0

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const srv = createServer()
    srv.once("error", fail)
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number }
      srv.close(() => ok(port))
    })
  })
}

async function waitForServer(url: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(url, { method: "POST", body: "{}", headers: { "content-type": "application/json" } })
      return
    } catch {
      await new Promise(r => setTimeout(r, 200))
    }
  }
  throw new Error("FastMCP server did not start")
}

describe.skipIf(!available)("Events interop: our client against a FastMCP server", () => {
  let server: ChildProcess | undefined
  let url = ""

  beforeAll(async () => {
    const port = await freePort()
    url = `http://127.0.0.1:${port}/mcp`
    server = spawn(python!, [join(dir, "server.py"), "--port", String(port)], { stdio: "ignore" })
    await waitForServer(url)
  }, 30_000)

  afterAll(() => {
    server?.kill("SIGTERM")
  })

  it("passes every probe check (list, poll, stream, cursor hand-over, resume)", async () => {
    const run = spawnSync(
      process.execPath,
      [join(dir, "probe.mjs"), "--url", url, "--name", "tick.demo", "--trigger", 'fire:{"group":"manual","n":"__N__"}'],
      { encoding: "utf8", timeout: 90_000 },
    )
    const lines = run.stdout
      .trim()
      .split("\n")
      .map(l => JSON.parse(l) as { check?: string; ok?: boolean; summary?: { failed: string[] } })
    const failed = lines.filter(l => l.check && !l.ok).map(l => l.check)
    expect(failed).toEqual([])
    expect(lines.filter(l => l.check).length).toBeGreaterThanOrEqual(20)
    expect(run.status).toBe(0)
  }, 120_000)
})
