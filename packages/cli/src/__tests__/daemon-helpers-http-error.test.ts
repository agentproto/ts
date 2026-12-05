/**
 * A >200-char daemon HTTP error body must reach the user intact.
 *
 * Regression test for the 200-char guillotine that used to truncate every
 * daemon HTTP error via `raw.slice(0, 200)` in httpPostJson / httpGetJson /
 * httpDelete — cutting the missing-credentials hint (~300 chars) off
 * mid-word. `formatHttpError` (_daemon-helpers.ts) is now the single place
 * all three call sites route through.
 */

import { createServer } from "node:http"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  describeDaemonError,
  formatHttpError,
  httpDelete,
  httpGetJson,
  httpPostJson,
} from "../commands/_daemon-helpers.js"

// Realistic stand-in for the daemon's missing_auth_credential body
// (define-agent-cli.ts:291) — well over the old 200-char cap. No embedded
// double-quotes, so its JSON-encoded form (LONG_JSON_BODY, below) is
// byte-for-byte identical to this raw string — keeps the assertions below
// simple without fighting JSON-escaping of the fixture itself.
const LONG_MESSAGE =
  "agent_start: spawn failed — [missing_auth_credential at opts.auth.credential] " +
  "agent-cli 'claude-code': no billing auth. Subscription → `claude setup-token`. " +
  "Api-key → `agentproto auth provider set anthropic sk-…`. " +
  "Add defaults.adapters.claude-code.auth.mode=api-key " +
  "in ~/.agentproto/config.json. Never inherited from the shell."

const LONG_JSON_BODY = JSON.stringify({
  error: "agent_spawn_failed",
  message: LONG_MESSAGE,
})

describe("formatHttpError", () => {
  it("surfaces a JSON body's message in full, unsliced", () => {
    expect(LONG_JSON_BODY.length).toBeGreaterThan(200)
    const err = formatHttpError(500, LONG_JSON_BODY)
    expect(err.message).toContain(LONG_MESSAGE)
    expect(err.message).not.toContain("[truncated]")
  })

  it("keeps the raw JSON body intact so error-code special-casing still works", () => {
    const err = formatHttpError(500, LONG_JSON_BODY)
    const bodyText = err.message.replace(/^HTTP \d+:\s*/, "")
    expect(JSON.parse(bodyText)).toEqual({
      error: "agent_spawn_failed",
      message: LONG_MESSAGE,
    })
  })

  it("caps a non-JSON body with a visible truncation marker, never mid-word silently", () => {
    const rawBody = "x".repeat(3000)
    const err = formatHttpError(500, rawBody)
    expect(err.message).toContain("…[truncated]")
    expect(err.message.length).toBeLessThan(rawBody.length)
  })

  it("passes a short non-JSON body through unchanged", () => {
    const err = formatHttpError(404, "not found")
    expect(err.message).toBe("HTTP 404: not found")
  })
})

describe("httpPostJson / httpGetJson / httpDelete — error body survives end to end", () => {
  let server: Server
  let baseUrl: string

  beforeEach(async () => {
    server = createServer((req, res) => {
      res.writeHead(500, { "content-type": "application/json" })
      res.end(LONG_JSON_BODY)
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as AddressInfo
    baseUrl = `http://127.0.0.1:${port}`
  })

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it("httpPostJson rejects with the full error body", async () => {
    await expect(httpPostJson(baseUrl, {})).rejects.toThrow(LONG_MESSAGE)
  })

  it("httpGetJson rejects with the full error body", async () => {
    await expect(httpGetJson(baseUrl)).rejects.toThrow(LONG_MESSAGE)
  })

  it("httpDelete rejects with the full error body", async () => {
    await expect(httpDelete(baseUrl)).rejects.toThrow(LONG_MESSAGE)
  })
})

describe("httpGetJson — abort signal", () => {
  let server: Server
  let baseUrl: string

  beforeEach(async () => {
    // Never respond, so only the abort signal can settle the request.
    server = createServer(() => {})
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as AddressInfo
    baseUrl = `http://127.0.0.1:${port}`
  })

  afterEach(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  it("rejects when the provided signal aborts", async () => {
    const controller = new AbortController()
    const pending = httpGetJson(baseUrl, { signal: controller.signal })
    setTimeout(() => controller.abort(), 10)

    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  })
})

describe("describeDaemonError — readable daemon errors", () => {
  // What the daemon returns today for `sessions start claude-code` with no
  // credential: the driver's multi-line hint wrapped in `agent_start: spawn
  // failed — [<code> at <path>]`, inside a JSON body.
  const HINT =
    "agent-cli 'claude-code': no billing credential configured. Set up one of:\n" +
    "  1. Subscription (Claude Pro/Max): install Claude Code, then run `agentproto config set defaults.harnesses.claude-code.auth.source claude-code-oauth`.\n" +
    "  2. API key: run `agentproto auth provider set anthropic <api-key> --harness claude-code`.\n" +
    "API keys exported in your shell are never used."
  const RAW = formatHttpError(
    500,
    JSON.stringify({
      error: "agent_spawn_failed",
      message: `agent_start: spawn failed — [missing_auth_credential at opts.auth.credential] ${HINT}`,
    }),
  ).message

  it("prints the message first, unescaped, with no JSON and no leading HTTP status", () => {
    const out = describeDaemonError(RAW)
    expect(out.startsWith("agent-cli 'claude-code': no billing credential configured.")).toBe(true)
    expect(out).not.toContain('{"error"')
    expect(out).not.toContain('\\"')
    expect(out).toContain("\n  1. Subscription")
    expect(out).toContain("\n  2. API key")
  })

  it("keeps the error codes and the status visible on a trailing line", () => {
    expect(describeDaemonError(RAW)).toBe(
      `${HINT}\n  (agent_spawn_failed, missing_auth_credential, HTTP 500)`,
    )
  })

  it("renders a plain daemon error as its message plus code and status", () => {
    const raw = formatHttpError(404, JSON.stringify({ error: "unknown_adapter", message: "no adapter 'nope'." })).message
    expect(describeDaemonError(raw)).toBe("no adapter 'nope'.\n  (unknown_adapter, HTTP 404)")
  })

  it("reads a typed `{error:{code}}` payload's code", () => {
    const raw = formatHttpError(409, JSON.stringify({ error: { code: "box_gone" }, message: "the box is gone." })).message
    expect(describeDaemonError(raw)).toBe("the box is gone.\n  (box_gone, HTTP 409)")
  })

  it("leaves anything else unchanged", () => {
    expect(describeDaemonError("HTTP 404: not found")).toBe("HTTP 404: not found")
    expect(describeDaemonError('HTTP 404: {"error":"no_such_session"}')).toBe('HTTP 404: {"error":"no_such_session"}')
    expect(describeDaemonError("connect ECONNREFUSED 127.0.0.1:1")).toBe("connect ECONNREFUSED 127.0.0.1:1")
  })
})
