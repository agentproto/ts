/**
 * The CALLER IDENTITY of a daemon-spawned session must reach the daemon's
 * `/mcp` gateway: that identity is what makes `message_parent` able to
 * report up (it refuses with "cannot identify the calling session" without
 * one) and what makes the spawns a session makes nest under it instead of
 * landing as depth-0 orphans (see `spawn-attach.ts`).
 *
 * The identity travels TWO ways, because one carrier is not enough:
 *   - the `?callerSessionId=` query on the mount URL (the historical
 *     carrier, read by the trust checks), and
 *   - the `x-agentproto-caller-session-id` header (the robust carrier: a
 *     client or intermediary that rebuilds the mount URL drops the query).
 *
 * And the mount is recognized as "this daemon's own endpoint" by ORIGIN +
 * PATH, not by exact string equality: an ambient mount (a project
 * `.mcp.json`, an operator's global MCP config, a config a supervisor passed
 * down) spells the same endpoint differently: `localhost` vs `127.0.0.1`,
 * a trailing slash, a `?host=…` query, and every one of those spellings
 * used to FAIL the exact match, so the mount was never identity-stamped and
 * the session went anonymous to the gateway.
 */

import { describe, it, expect } from "vitest"
import { createServer } from "node:http"
import { AddressInfo } from "node:net"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import {
  buildDaemonSelfMountEntry,
  stampDaemonCallerSessionId,
  stripSessionTokenHeaders,
} from "../spawn/session-spawn.js"
import { callerSessionIdFromMcpPath } from "../spawn/session-spawn/mcp-mounts.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

/** The identity header's wire name (spelled out here, not imported, so the
 *  test states the CONTRACT rather than the implementation's constant). */
const CALLER_IDENTITY_HEADER = "x-agentproto-caller-session-id"

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

function noopConversations(): ConversationStore {
  return {
    async open() {},
    async appendTurn() {},
    async read() {
      return { meta: {} as never, turns: [] }
    },
    async list() {
      return []
    },
    pathFor: (id: string) => id,
  }
}

function noopHeartbeat(): HeartbeatRunner {
  return {
    start() {},
    stop() {},
    async fireNow() {},
  }
}

describe("caller identity on a daemon mount", () => {
  it("the claude-code self-mount carries the session identity in the path, query and header", () => {
    // The mount the daemon hands a claude-code (ACP) session: the identity
    // must survive a client that rebuilds the URL or drops the query string,
    // so it travels in the path and a header as well as in the query.
    const entry = buildDaemonSelfMountEntry("http://127.0.0.1:18790/mcp", {
      delegationDenied: false,
      callerSessionId: "sess_abc",
    })
    expect(entry.ref).toContain("/mcp/caller/sess_abc")
    expect(entry.ref).toContain("callerSessionId=sess_abc")
    expect(entry.headers?.[CALLER_IDENTITY_HEADER]).toBe("sess_abc")
  })

  it("an ACP harness mount that drops the query string still carries identity in the path", () => {
    // ACP harnesses receive the MCP server as {type:"http", url, headers}.
    // Some clients rebuild the URL and drop its query string; the path-carried
    // identity keeps the caller session attached (query-string loss).
    const entry = buildDaemonSelfMountEntry("http://127.0.0.1:18790/mcp", {
      delegationDenied: false,
      callerSessionId: "sess_acp_child",
    })
    const url = new URL(entry.ref!)
    // Simulate a client that strips query params but keeps the path.
    url.search = ""
    expect(url.pathname).toBe("/mcp/caller/sess_acp_child")
    expect(callerSessionIdFromMcpPath(url.toString())).toBe("sess_acp_child")
  })

  it("stamps a mount that spells this daemon's endpoint differently (localhost vs 127.0.0.1)", () => {
    // The ambient spelling an operator's config carries. The exact-string
    // match missed it, so the session reached the daemon anonymously: no
    // `message_parent`, and its spawns landed as depth-0 orphans.
    const stamped = stampDaemonCallerSessionId(
      [{ name: "agentproto", transport: "http", ref: "http://localhost:18790/mcp" }],
      { daemonMcpUrl: "http://127.0.0.1:18790/mcp", callerSessionId: "sess_child" },
    )
    // Identity is carried three ways (path survives query stripping, query is
    // the historical carrier, header survives URL rebuilds).
    expect(stamped?.[0]?.ref).toContain("/mcp/caller/sess_child")
    expect(stamped?.[0]?.ref).toContain("callerSessionId=sess_child")
    expect(stamped?.[0]?.ref?.startsWith("http://localhost:18790/mcp/caller/sess_child")).toBe(true)
    expect(stamped?.[0]?.headers?.[CALLER_IDENTITY_HEADER]).toBe("sess_child")
  })

  it("upgrades an existing query+header mount to also carry the path identity", () => {
    // Older mounts carried identity in query+header only. Upgrading adds the
    // path carrier so query-string-dropping clients can still identify.
    const stamped = stampDaemonCallerSessionId(
      [{ name: "agentproto", transport: "http", ref: "http://127.0.0.1:18790/mcp?callerSessionId=sess_old", headers: { [CALLER_IDENTITY_HEADER]: "sess_old" } }],
      { daemonMcpUrl: "http://127.0.0.1:18790/mcp", callerSessionId: "sess_old" },
    )!
    expect(stamped[0]?.ref).toContain("/mcp/caller/sess_old")
    expect(stamped[0]?.ref).toContain("callerSessionId=sess_old")
    expect(stamped[0]?.headers?.[CALLER_IDENTITY_HEADER]).toBe("sess_old")
  })

  it("leaves a foreign endpoint and the scoped orchestrator sub-gateway untouched", () => {
    const foreign = { name: "other", transport: "http" as const, ref: "https://example.com/mcp" }
    const scoped = {
      name: "orchestrator",
      transport: "http" as const,
      ref: "http://127.0.0.1:18790/mcp/orchestrator?scope=tok",
    }
    const stamped = stampDaemonCallerSessionId([foreign, scoped], {
      daemonMcpUrl: "http://127.0.0.1:18790/mcp",
      callerSessionId: "sess_child",
    })
    expect(stamped).toEqual([foreign, scoped])
  })

  it("the gateway resolves the caller from the identity header when the URL carries no query", async () => {
    const seen: (string | undefined)[] = []
    const mcpServerFactory = async (
      _denyTools?: ReadonlySet<string>,
      callerSessionId?: string,
    ) => {
      seen.push(callerSessionId)
      const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
      server.tool("probe", "probe", {}, async () => ({
        content: [{ type: "text" as const, text: "ok" }],
      }))
      return server
    }
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
    })
    try {
      // A client that dropped the query (rebuilt the mount URL) but kept the
      // header: the gateway must still know WHO is calling.
      const client = new Client({ name: "identity-header-test", version: "0.0.1" })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
          requestInit: { headers: { [CALLER_IDENTITY_HEADER]: "sess_header_only" } },
        }),
      )
      await client.listTools()
      await client.close()
      expect(seen).toContain("sess_header_only")
    } finally {
      await http.stop()
    }
  })

  it("the gateway resolves the caller from the path when the query is dropped and no header is sent", async () => {
    // A client that rebuilds the mount URL and keeps only the path (drops the
    // query string and does not forward custom headers) — a client symptom where the caller identity must still reach the gateway.
    const seen: (string | undefined)[] = []
    const mcpServerFactory = async (
      _denyTools?: ReadonlySet<string>,
      callerSessionId?: string,
    ) => {
      seen.push(callerSessionId)
      const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
      server.tool("probe", "probe", {}, async () => ({
        content: [{ type: "text" as const, text: "ok" }],
      }))
      return server
    }
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
    })
    try {
      const client = new Client({ name: "identity-path-test", version: "0.0.1" })
      // Connect to the PATH form, no query, no identity header.
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/caller/sess_path_only`)),
      )
      await client.listTools()
      await client.close()
      expect(seen).toContain("sess_path_only")
    } finally {
      await http.stop()
    }
  })
})

describe("caller identity on an imported-MCP passthrough mount", () => {
  const TOKEN_HEADER = "x-agentproto-session-token"
  const DAEMON = "http://127.0.0.1:18790/mcp"

  it("stamps an imported mount with both the query and the header", () => {
    const stamped = stampDaemonCallerSessionId(
      [{ name: "imported", transport: "http", ref: `${DAEMON}/imported/imp1` }],
      { daemonMcpUrl: DAEMON, callerSessionId: "sess_imp" },
    )!
    expect(stamped[0]?.ref).toBe(`${DAEMON}/imported/imp1?callerSessionId=sess_imp`)
    expect(stamped[0]?.headers?.[CALLER_IDENTITY_HEADER]).toBe("sess_imp")
  })

  it("adds the missing header to an imported mount that already carries our query", () => {
    const stamped = stampDaemonCallerSessionId(
      [{ name: "imported", transport: "http", ref: `${DAEMON}/imported/imp1?callerSessionId=sess_imp` }],
      { daemonMcpUrl: DAEMON, callerSessionId: "sess_imp" },
    )!
    expect(stamped[0]?.ref).toBe(`${DAEMON}/imported/imp1?callerSessionId=sess_imp`)
    expect(stamped[0]?.headers?.[CALLER_IDENTITY_HEADER]).toBe("sess_imp")
  })

  it("never adds the session token to an imported mount", () => {
    const stamped = stampDaemonCallerSessionId(
      [
        { name: "agentproto", transport: "http", ref: DAEMON },
        { name: "imported", transport: "http", ref: `${DAEMON}/imported/imp1` },
      ],
      { daemonMcpUrl: DAEMON, callerSessionId: "sess_imp", sessionToken: "apst_test" },
    )!
    const agentproto = stamped.find(e => e.name === "agentproto")
    const imported = stamped.find(e => e.name === "imported")
    expect(agentproto?.headers?.[TOKEN_HEADER]).toBe("apst_test")
    expect(imported?.headers?.[TOKEN_HEADER]).toBeUndefined()
    expect(JSON.stringify(stripSessionTokenHeaders(stamped))).not.toContain("apst_test")
  })

  it("leaves a foreign origin, an unrelated path, and a foreign pin untouched", () => {
    const foreignOrigin = {
      name: "foreign",
      transport: "http" as const,
      ref: "https://example.com/mcp/imported/imp1",
    }
    const unrelatedPath = {
      name: "other",
      transport: "http" as const,
      ref: `${DAEMON}/tools/imported/imp1`,
    }
    const foreignPin = {
      name: "pinned",
      transport: "http" as const,
      ref: `${DAEMON}/imported/imp1?callerSessionId=sess_other`,
    }
    // A path that merely starts with the passthrough prefix, and the bare
    // `/imported` collection (no import id), are not the passthrough.
    const lookalikePath = {
      name: "lookalike",
      transport: "http" as const,
      ref: `${DAEMON}/importedfoo`,
    }
    const bareCollection = {
      name: "bare",
      transport: "http" as const,
      ref: `${DAEMON}/imported`,
    }
    const stamped = stampDaemonCallerSessionId(
      [foreignOrigin, unrelatedPath, foreignPin, lookalikePath, bareCollection],
      { daemonMcpUrl: DAEMON, callerSessionId: "sess_imp" },
    )!
    expect(stamped).toEqual([foreignOrigin, unrelatedPath, foreignPin, lookalikePath, bareCollection])
  })
})
