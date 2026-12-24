/**
 * A real `agentproto serve` daemon for the conformance runner, driven over its
 * MCP endpoint exactly as a user's MCP client drives it (agent_start,
 * agent_prompt, agent_interrupt, session_restart, agent_set_model, agent_kill,
 * session events). Nothing here reaches into adapter internals: what a
 * scenario sees is what a user sees.
 *
 * Isolation: the daemon runs with its own HOME (so ~/.agentproto, ~/.claude,
 * ~/.config/opencode, ~/.mastracode ... start empty), its own workspace dir
 * and its own port, so a run never touches the operator's daemon or login.
 */

import { spawn } from "node:child_process"
import { mkdir, readFile } from "node:fs/promises"
import { createServer } from "node:net"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

/** A free localhost TCP port. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** Parse an MCP tool result: JSON text content, or a tool-level error. */
export function parseToolResult(result) {
  const text = result?.content?.find?.((c) => c.type === "text")?.text
  if (result?.isError) {
    const error = new Error(text ?? "tool error")
    error.toolError = true
    throw error
  }
  if (typeof text !== "string") return result
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/**
 * The daemon's bearer token, or null while runtime.json is missing or still
 * being written: the file exists before its content is complete.
 */
async function readToken(path) {
  try {
    return JSON.parse(await readFile(path, "utf8")).token ?? null
  } catch {
    return null
  }
}

/**
 * Boot a daemon. `env` is the WHOLE daemon env (the caller builds it, so no
 * ambient credential leaks in by accident); `cli` is the path to cli.mjs.
 */
export async function startDaemon({ cli, home, workspace, env, log = () => {} }) {
  await mkdir(home, { recursive: true })
  await mkdir(workspace, { recursive: true })
  const port = await freePort()
  const child = spawn(process.execPath, [cli, "serve", "--workspace", workspace, "--port", String(port)], {
    cwd: workspace,
    env: { ...env, HOME: home, AGENTPROTO_HOME: join(home, ".agentproto") },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let exited = null
  const output = []
  const keep = (chunk) => {
    for (const line of String(chunk).split("\n")) {
      if (!line.trim()) continue
      output.push(line)
      if (output.length > 400) output.shift()
      log(line)
    }
  }
  child.stdout.on("data", keep)
  child.stderr.on("data", keep)
  child.on("exit", (code, signal) => {
    exited = { code, signal }
  })
  async function stopChild() {
    if (exited) return
    child.kill("SIGTERM")
    const until = Date.now() + 15_000
    while (!exited && Date.now() < until) await sleep(200)
    if (!exited) child.kill("SIGKILL")
  }

  // The daemon's own entry first (it holds the token); the workspace file is the fallback of an older daemon.
  const registryMeta = join(home, ".agentproto", "daemons", `${port}.json`)
  const runtimeMeta = join(workspace, ".agentproto", "runtime.json")
  let token = null
  let client
  // A daemon left running after a failed boot keeps the runner alive until the
  // CI job times out, so every failure below stops it first.
  try {
    const deadline = Date.now() + 120_000
    while (!token) {
      if (exited) throw new Error(`daemon exited before it was healthy (${JSON.stringify(exited)}): ${output.slice(-5).join(" | ")}`)
      if (Date.now() > deadline) throw new Error(`daemon not healthy after 120s: ${output.slice(-5).join(" | ")}`)
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`)
        if (res.ok) token = (await readToken(registryMeta)) ?? (await readToken(runtimeMeta))
      } catch {
        // not up yet
      }
      if (!token) await sleep(500)
    }
    // Loaded here, not at module top, so the suite's pure unit tests run
    // without the workspace installed.
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js")
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    })
    client = new Client({ name: "agentproto-conformance", version: "0.1.0" }, { capabilities: {} })
    await client.connect(transport)
  } catch (error) {
    await stopChild()
    throw error
  }

  async function call(name, args = {}, { timeoutMs = 600_000 } = {}) {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs, resetTimeoutOnProgress: true })
    return parseToolResult(result)
  }

  async function stop() {
    try {
      await client.close()
    } catch {
      // already closed
    }
    await stopChild()
  }

  return { port, token, client, call, stop, output, pid: child.pid, get exited() { return exited } }
}
