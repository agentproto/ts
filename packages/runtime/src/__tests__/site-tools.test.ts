/**
 * The three site verbs, over a fake hosting service: what the contract's
 * conformance recipe asks this side to prove, with no network and no
 * credential.
 *
 * The interesting properties are ordering, confinement and refusal, so most
 * cases read three logs the harness keeps: `events` (what happened, in what
 * order), `calls` (every request the fake service saw) and `consumed` (what
 * the approvals engine was asked to consume, with which binding). "The
 * service was never asked" is `calls.length === 0`.
 */

import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { ApprovalsEngine } from "../approvals/engine.js"
import { SITE_PUBLISH_TARGET, SITE_STOP_TARGET } from "../approvals/requestable-targets.js"
import { ApprovalError, type ApprovalRequester } from "../approvals/types.js"
import type { FetchLike } from "../remote-providers/cloudflare-api.js"
import type { SessionsRegistry } from "../sessions/types.js"
import { archiveSourceTree, buildArchive, digestOf } from "../sites/archive.js"
import type { SiteProviderHandle } from "../sites/adapters.js"
import { registerSiteTools } from "../sites/tools.js"
import { SiteError, isValidSlug } from "../sites/types.js"

// ── fixtures ──────────────────────────────────────────────────────────

const SITE_ID = `s_${"a1b2c3d4e5".repeat(2)}`
const OTHER_SITE_ID = `s_${"0f".repeat(10)}`
const FIXED_DIGEST = `sha256:${"0".repeat(64)}`

/**
 * Two sessions: `parent` was spawned at the root (the operator owns it) and
 * `child` was spawned by `parent`. `stranger` owns nobody. Each records the
 * working directory a publish is confined to.
 */
let workdir: string

interface FakeSession {
  id: string
  parentSessionId?: string
  cwd: string
  /** True for a session running inside a sandbox: its `cwd` is a box path. */
  remote?: boolean
  sandboxId?: string
}

function sessionsTable(cwd: string): Record<string, FakeSession> {
  return {
    parent: { id: "parent", cwd },
    child: { id: "child", parentSessionId: "parent", cwd },
    stranger: { id: "stranger", cwd },
  }
}

let table: ReturnType<typeof sessionsTable>
let registry: Pick<SessionsRegistry, "get">

function siteBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    siteId: SITE_ID,
    sub: "sub_1",
    slug: "demo",
    version: 1,
    state: "live",
    hostname: "acme-demo.example.com",
    url: "https://acme-demo.example.com",
    entry: "server.mjs",
    port: 8080,
    digest: FIXED_DIGEST,
    database: { kind: "none", state: "none" },
    createdAt: "2027-01-01T00:00:00.000Z",
    ...over,
  }
}

interface Call {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
}

type Responder = (call: Call) => { status: number; body: unknown }

interface Consumed {
  id: string
  payload: unknown
  bind?: { target?: string }
  requester: ApprovalRequester
}

interface Harness {
  client: Client
  calls: Call[]
  events: string[]
  consumed: Consumed[]
  close(): Promise<void>
}

interface HarnessOptions {
  /** `?callerSessionId=`: absent ⇒ the operator. */
  callerSessionId?: string
  /** How the fake approvals engine answers. */
  approval?: "approved" | "already_consumed" | "mismatch" | "missing" | "not_approved" | "delegated"
  /** Defaults to a 200 for reads and a 201 for a publish. */
  respond?: Responder
  baseUrl?: string
  apiKey?: string
  /** The home directory the source confinement must stay out of. */
  homeDir?: string
}

function provider(baseUrl: string, apiKey: string): SiteProviderHandle {
  return {
    slug: "sites-http",
    name: "HTTP hosting service",
    version: "1",
    description: "test provider",
    requiresSetup: true,
    authRequired: true,
    config: { baseUrl, apiKey },
    setupFields: [],
    check: async () => true,
    token: async () => apiKey,
  }
}

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const calls: Call[] = []
  const events: string[] = []
  const consumed: Consumed[] = []
  const baseUrl = options.baseUrl ?? "https://host.example.com"
  const apiKey = options.apiKey ?? "key-1"
  const respond: Responder =
    options.respond ??
    (call => ({ status: call.method === "GET" ? 200 : 201, body: { site: siteBody() } }))

  const fetchImpl: FetchLike = async (url, init) => {
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      headers: init?.headers ?? {},
      ...(init?.body !== undefined ? { body: init.body } : {}),
    }
    events.push(`fetch ${call.method} ${new URL(url).pathname}`)
    calls.push(call)
    const { status, body } = respond(call)
    const bodyText = typeof body === "string" ? body : JSON.stringify(body)
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: () => null },
      json: async () => JSON.parse(bodyText) as unknown,
      text: async () => bodyText,
    }
  }

  const mode = options.approval ?? "approved"
  const approvals = {
    get: (id: string) => {
      if (mode === "missing") return undefined
      return {
        id,
        target: SITE_PUBLISH_TARGET,
        status: "approved",
        decision: {
          decision: "approved",
          channel: "terminal",
          decidedAt: "2027-01-01T00:00:00.000Z",
          ...(mode === "delegated" ? { by: "delegated:op-1" } : {}),
        },
      }
    },
    consume: (
      id: string,
      requester: ApprovalRequester,
      payload: unknown,
      bind?: { target?: string },
    ) => {
      events.push("consume")
      consumed.push({ id, payload, ...(bind ? { bind } : {}), requester })
      if (mode === "already_consumed") {
        throw new ApprovalError("approval_already_consumed", `approval ${id} was already consumed`)
      }
      if (mode === "not_approved") {
        throw new ApprovalError("approval_pending", `approval ${id} is pending`)
      }
      if (mode === "mismatch") {
        throw new ApprovalError("payload_mismatch", `approval ${id} is bound to a different payload`)
      }
      return { id, status: "consumed" }
    },
  } as unknown as ApprovalsEngine

  const server = new McpServer({ name: "site-tools-test", version: "0.0.0" })
  registerSiteTools(server, {
    registry,
    approvals,
    ...(options.callerSessionId !== undefined ? { callerSessionId: options.callerSessionId } : {}),
    resolveProvider: async () => provider(baseUrl, apiKey),
    homeDir: options.homeDir ?? join(tmpdir(), "site-tools-not-a-home"),
    fetch: fetchImpl,
    newId: (() => {
      let n = 0
      return () => `id-${++n}`
    })(),
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "site-tools-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return {
    client,
    calls,
    events,
    consumed,
    close: async () => {
      await client.close()
    },
  }
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  return text
}

function isError(result: Awaited<ReturnType<Client["callTool"]>>): boolean {
  return (result as { isError?: boolean }).isError === true
}

// A package on disk, inside the sessions' working directory.
let root: string

beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), "site-tools-"))
  root = join(workdir, "app")
  await mkdir(join(root, "src"), { recursive: true })
  await writeFile(join(root, "server.mjs"), "console.log('hello')\n")
  await writeFile(join(root, "src/util.mjs"), "export const x = 1\n")
  await writeFile(join(root, "run.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  table = sessionsTable(workdir)
  registry = { get: (id: string) => table[id] } as unknown as Pick<SessionsRegistry, "get">
})

afterEach(async () => {
  await rm(workdir, { recursive: true, force: true })
})

const PUBLISH_ARGS = {
  approvalId: "apr_1",
  action: "create" as const,
  slug: "demo",
  expectedVersion: 0,
  entry: "server.mjs",
  port: 8080,
}

// ── the session gate ──────────────────────────────────────────────────

describe("site_publish: the session gate comes first", () => {
  it("refuses a session the daemon does not hold, with a stable code", async () => {
    const h = await harness({ callerSessionId: "parent" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root, sessionId: "ghost" },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("session_not_found")
      expect(h.events).toEqual([])
    } finally {
      await h.close()
    }
  })

  it("refuses a session the caller does not own, and says so", async () => {
    const h = await harness({ callerSessionId: "stranger" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root, sessionId: "child" },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("session_not_owned")
      expect(textOf(result)).toContain("may only be driven by its owner")
      expect(h.calls).toHaveLength(0)
      expect(h.events).toEqual([])
    } finally {
      await h.close()
    }
  })

  it("requires a session: a publish is confined to one's working directory", async () => {
    const h = await harness({})
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("session_required")
      expect(h.events).toEqual([])
    } finally {
      await h.close()
    }
  })

  it("lets the session's owner publish for it", async () => {
    const h = await harness({ callerSessionId: "parent" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root, sessionId: "child" },
      })
      expect(isError(result)).toBe(false)
      expect(h.calls).toHaveLength(1)
    } finally {
      await h.close()
    }
  })
})

// ── the source is confined ───────────────────────────────────────────

describe("site_publish: the source stays inside the session's working directory", () => {
  it("refuses a directory outside it", async () => {
    const outside = await mkdtemp(join(tmpdir(), "site-outside-"))
    try {
      await writeFile(join(outside, "server.mjs"), "console.log('x')\n")
      const h = await harness({ callerSessionId: "parent" })
      try {
        const result = await h.client.callTool({
          name: "site_publish",
          arguments: { ...PUBLISH_ARGS, sourceDir: outside },
        })
        expect(isError(result)).toBe(true)
        expect(textOf(result)).toContain("source_outside_session")
        expect(h.events).toEqual([])
      } finally {
        await h.close()
      }
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it("refuses a symlinked source that points outside it", async () => {
    const outside = await mkdtemp(join(tmpdir(), "site-outside-"))
    try {
      await writeFile(join(outside, "server.mjs"), "console.log('x')\n")
      const linkPath = join(workdir, "escape")
      await symlink(outside, linkPath)
      const h = await harness({ callerSessionId: "parent" })
      try {
        const result = await h.client.callTool({
          name: "site_publish",
          arguments: { ...PUBLISH_ARGS, sourceDir: linkPath },
        })
        expect(isError(result)).toBe(true)
        expect(textOf(result)).toContain("source_outside_session")
      } finally {
        await h.close()
      }
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it.each([
    [".ssh", "directory"],
    [".env", "file"],
    [".git", "directory"],
    ["id.pem", "file"],
    ["serverkey.key", "file"],
    [".npmrc", "file"],
  ] as const)("refuses a package carrying %s (a %s), rather than warning", async (name, kind) => {
    if (kind === "directory") await mkdir(join(root, name), { recursive: true })
    else await writeFile(join(root, name), "secret\n")
    const h = await harness({ callerSessionId: "parent" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("archive_unsafe")
      expect(h.calls).toHaveLength(0)
      expect(h.events).toEqual([])
    } finally {
      await h.close()
    }
  })

  it("refuses a symbolic link inside the package", async () => {
    await symlink(join(root, "server.mjs"), join(root, "alias.mjs"))
    const h = await harness({ callerSessionId: "parent" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("archive_unsafe")
      expect(h.calls).toHaveLength(0)
    } finally {
      await h.close()
    }
  })

  it("refuses a session running in a sandbox, with a clear source_not_local", async () => {
    table.parent = { ...table.parent, remote: true, sandboxId: "sbx_1" }
    const h = await harness({ callerSessionId: "parent" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      const text = textOf(result)
      expect(text).toContain("source_not_local")
      expect(text).toContain("sandbox")
      expect(h.calls).toHaveLength(0)
      expect(h.events).toEqual([])
    } finally {
      await h.close()
    }
  })

  it("refuses a working directory that is the home directory", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "site-home-"))
    try {
      await writeFile(join(fakeHome, "server.mjs"), "console.log('x')\n")
      table.parent = { ...table.parent, cwd: fakeHome }
      const h = await harness({ callerSessionId: "parent", homeDir: fakeHome })
      try {
        const result = await h.client.callTool({
          name: "site_publish",
          arguments: { ...PUBLISH_ARGS, sourceDir: fakeHome },
        })
        expect(isError(result)).toBe(true)
        expect(textOf(result)).toContain("source_outside_session")
        expect(h.events).toEqual([])
      } finally {
        await h.close()
      }
    } finally {
      await rm(fakeHome, { recursive: true, force: true })
    }
  })

  it("refuses a working directory that contains the home directory", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "site-home-"))
    try {
      table.parent = { ...table.parent, cwd: tmpdir() }
      const h = await harness({ callerSessionId: "parent", homeDir: fakeHome })
      try {
        const result = await h.client.callTool({
          name: "site_publish",
          arguments: { ...PUBLISH_ARGS, sourceDir: root },
        })
        expect(isError(result)).toBe(true)
        expect(textOf(result)).toContain("source_outside_session")
        expect(h.events).toEqual([])
      } finally {
        await h.close()
      }
    } finally {
      await rm(fakeHome, { recursive: true, force: true })
    }
  })

  it("refuses a hard link inside the package", async () => {
    await link(join(root, "server.mjs"), join(root, "same.mjs"))
    const h = await harness({ callerSessionId: "parent" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("archive_unsafe")
    } finally {
      await h.close()
    }
  })
})

// ── the approval ──────────────────────────────────────────────────────

describe("site_publish: the approval is consumed before any network call", () => {
  it("consumes on the strict payload, bound to the target, then posts", async () => {
    const h = await harness({ callerSessionId: "parent" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(false)
      expect(h.events).toEqual(["consume", "fetch POST /v1/sites"])
      expect(h.consumed[0]!.bind).toEqual({ target: SITE_PUBLISH_TARGET })
      expect(h.consumed[0]!.payload).toEqual({
        action: "create",
        slug: "demo",
        expectedVersion: 0,
        digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        entry: "server.mjs",
        port: 8080,
      })
      expect(h.consumed[0]!.requester).toEqual({ sessionId: "parent" })
    } finally {
      await h.close()
    }
  })

  it("never calls the service when the approval was already consumed", async () => {
    const h = await harness({ callerSessionId: "parent", approval: "already_consumed" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("approval_already_consumed")
      expect(h.calls).toHaveLength(0)
      expect(h.events).toEqual(["consume"])
    } finally {
      await h.close()
    }
  })

  it("never calls the service when the approval is bound to another payload", async () => {
    const h = await harness({ callerSessionId: "parent", approval: "mismatch" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("approval_refused")
      expect(textOf(result)).toContain("payload_mismatch")
      expect(h.calls).toHaveLength(0)
    } finally {
      await h.close()
    }
  })

  it("refuses an approval a delegated agent decided, and stays off the network", async () => {
    const h = await harness({ callerSessionId: "parent", approval: "delegated" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("approval_delegated")
      expect(h.calls).toHaveLength(0)
      expect(h.events).toEqual([])
    } finally {
      await h.close()
    }
  })

  it("relays a not-found approval unchanged and stays off the network", async () => {
    const h = await harness({ callerSessionId: "parent", approval: "missing" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("approval_not_found")
      expect(h.calls).toHaveLength(0)
    } finally {
      await h.close()
    }
  })

  it("buckets an approval that is not approved yet under approval_refused", async () => {
    const h = await harness({ callerSessionId: "parent", approval: "not_approved" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("approval_refused")
      expect(h.calls).toHaveLength(0)
    } finally {
      await h.close()
    }
  })

  it("stops before the approval when the package does not match the expected digest", async () => {
    const h = await harness({ callerSessionId: "parent" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root, digest: FIXED_DIGEST },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("digest_mismatch")
      expect(h.events).toEqual([])
    } finally {
      await h.close()
    }
  })

  it("refuses an entry point the package does not carry", async () => {
    const h = await harness({ callerSessionId: "parent" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root, entry: "missing.mjs" },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("entry_not_in_archive")
      expect(h.events).toEqual([])
    } finally {
      await h.close()
    }
  })
})

// ── the package and the request ───────────────────────────────────────

describe("site_publish: what it sends, and what it never invents", () => {
  it("transmits action, slug, expectedVersion, digest, entry, port and an idempotency key", async () => {
    const h = await harness({ callerSessionId: "parent" })
    try {
      await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root, action: "replace", expectedVersion: 2 },
      })
      const call = h.calls[0]!
      expect(call.url).toBe("https://host.example.com/v1/sites")
      expect(call.method).toBe("POST")
      expect(call.headers["idempotency-key"]).toBeTruthy()
      expect(call.headers["x-request-id"]).toBeTruthy()
      expect(call.headers["content-encoding"]).toBeUndefined()
      const body = JSON.parse(call.body!) as Record<string, unknown>
      expect(body.action).toBe("replace")
      expect(body.slug).toBe("demo")
      expect(body.expectedVersion).toBe(2)
      expect(body.entry).toBe("server.mjs")
      expect(body.port).toBe(8080)
      expect(body.approvalId).toBe("apr_1")
      expect(body.source).toEqual({ kind: "files" })
      expect(body.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(typeof body.archive).toBe("string")
      // The service names the site: the request must not carry one.
      expect(body).not.toHaveProperty("siteId")
      expect(body).not.toHaveProperty("hostname")
    } finally {
      await h.close()
    }
  })

  it("reports the site the service returned, not one of its own", async () => {
    const h = await harness({ callerSessionId: "parent" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      const parsed = JSON.parse(textOf(result)) as { status: string; site: Record<string, unknown> }
      expect(parsed.status).toBe("live")
      expect(parsed.site.siteId).toBe(SITE_ID)
      expect(parsed.site.hostname).toBe("acme-demo.example.com")
    } finally {
      await h.close()
    }
  })

  it("builds the same bytes twice, with the volatile header fields pinned", async () => {
    const first = await archiveSourceTree(root)
    const second = await archiveSourceTree(root)
    expect(first.digest).toBe(second.digest)
    expect(Buffer.compare(Buffer.from(first.bytes), Buffer.from(second.bytes))).toBe(0)
    expect(first.digest).toBe(digestOf(first.bytes))
    const tarHeader = gunzipSync(Buffer.from(first.bytes)).subarray(0, 512)
    expect(tarHeader.subarray(136, 148).toString().replace(/\0/g, "")).toBe("00000000000")
    expect(tarHeader.subarray(108, 116).toString().replace(/\0/g, "")).toBe("0000000")
    expect(tarHeader.subarray(116, 124).toString().replace(/\0/g, "")).toBe("0000000")
    expect([...Buffer.from(first.bytes).subarray(4, 8)]).toEqual([0, 0, 0, 0])
  })

  it.each([
    ["/absolute.mjs"],
    ["../escape.mjs"],
    ["back\\slash.mjs"],
    ["control\u0001.mjs"],
    [".ssh/id_rsa"],
    ["keys/id.pem"],
    [`${"x".repeat(101)}/file.mjs`],
  ])("refuses the archive path %j", async path => {
    expect(() => buildArchive([{ path, content: new Uint8Array([1]) }])).toThrow(SiteError)
  })

  it("refuses a package carrying the same path twice", () => {
    expect(() =>
      buildArchive([
        { path: "a.mjs", content: new Uint8Array([1]) },
        { path: "a.mjs", content: new Uint8Array([2]) },
      ]),
    ).toThrow(/twice/)
  })
})

// ── what the service answers ──────────────────────────────────────────

describe("site_publish: the service's answers", () => {
  it("reports a 202 as in progress, never as success", async () => {
    const h = await harness({
      callerSessionId: "parent",
      respond: () => ({ status: 202, body: { site: siteBody({ state: "pending", version: 2 }) } }),
    })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(false)
      const parsed = JSON.parse(textOf(result)) as { status: string; message?: string }
      expect(parsed.status).toBe("pending")
      expect(parsed.message).toContain("not live yet")
    } finally {
      await h.close()
    }
  })

  it.each([
    [403, "not_allowed"],
    [403, "forbidden"],
    [409, "hostname_taken"],
    [412, "approval_required"],
    [422, "archive_unsafe"],
    [429, "host_full"],
    [429, "quota_exceeded"],
  ])("turns a %i %s into a readable tool error without leaking", async (status, code) => {
    const h = await harness({
      callerSessionId: "parent",
      respond: () => ({ status, body: { error: { code, message: "refused by the host" } } }),
    })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      const text = textOf(result)
      expect(text).toContain(code)
      expect(text).not.toContain("host.example.com")
      expect(text).not.toContain("key-1")
    } finally {
      await h.close()
    }
  })

  it("surfaces a site the host reported failed as an error, not a success", async () => {
    const h = await harness({
      callerSessionId: "parent",
      respond: () => ({
        status: 200,
        body: { site: siteBody({ state: "failed", lastError: { code: "health_timeout", message: "no health" } }) },
      }),
    })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("provider_failed")
    } finally {
      await h.close()
    }
  })

  it("keeps the base URL out of every message", async () => {
    const h = await harness({
      callerSessionId: "parent",
      respond: () => ({ status: 500, body: "not json at all" }),
    })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).not.toContain("host.example.com")
    } finally {
      await h.close()
    }
  })
})

// ── endpoint and auth are configuration ───────────────────────────────

describe("the endpoint and the bearer come from the provider's configuration", () => {
  it("calls the configured base URL with the configured credential", async () => {
    const h = await harness({
      callerSessionId: "parent",
      baseUrl: "https://other.example.net/sub",
      apiKey: "second-key",
    })
    try {
      await h.client.callTool({ name: "site_status", arguments: { siteId: SITE_ID } })
      const call = h.calls[0]!
      expect(call.url).toBe(`https://other.example.net/sub/v1/sites/${SITE_ID}`)
      expect(call.headers.authorization).toBe("Bearer second-key")
      expect(call.method).toBe("GET")
    } finally {
      await h.close()
    }
  })

  it("refuses to act when no provider is configured", async () => {
    const server = new McpServer({ name: "site-tools-unconfigured", version: "0.0.0" })
    registerSiteTools(server, {
      registry,
      resolveProvider: async () => {
        throw new SiteError("site_not_configured", "nothing configured on this machine")
      },
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "site-tools-unconfigured-client", version: "0.0.0" })
    await client.connect(clientTransport)
    try {
      const result = await client.callTool({ name: "site_status", arguments: { siteId: SITE_ID } })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("site_not_configured")
    } finally {
      await client.close()
    }
  })
})

// ── the other two verbs ───────────────────────────────────────────────

describe("site_status and site_stop", () => {
  it("reads one site, with no approval", async () => {
    const h = await harness({ callerSessionId: "parent" })
    try {
      const result = await h.client.callTool({ name: "site_status", arguments: { siteId: SITE_ID } })
      expect(isError(result)).toBe(false)
      expect(JSON.parse(textOf(result))).toMatchObject({ siteId: SITE_ID, state: "live" })
      expect(h.calls[0]!.url).toBe(`https://host.example.com/v1/sites/${SITE_ID}`)
      expect(h.events).toEqual([`fetch GET /v1/sites/${SITE_ID}`])
    } finally {
      await h.close()
    }
  })

  it("stops one site only after consuming its own approval", async () => {
    const h = await harness({
      callerSessionId: "parent",
      respond: call =>
        call.url.endsWith("/stop")
          ? { status: 200, body: { site: siteBody({ state: "stopped", stoppedAt: "2027-01-02T00:00:00.000Z" }) } }
          : { status: 200, body: { site: siteBody() } },
    })
    try {
      const result = await h.client.callTool({
        name: "site_stop",
        arguments: { approvalId: "apr_stop", siteId: SITE_ID, expectedVersion: 3 },
      })
      expect(isError(result)).toBe(false)
      expect(h.events).toEqual(["consume", `fetch POST /v1/sites/${SITE_ID}/stop`])
      expect(h.consumed[0]!.bind).toEqual({ target: SITE_STOP_TARGET })
      expect(h.consumed[0]!.payload).toEqual({ siteId: SITE_ID, expectedVersion: 3 })
      const call = h.calls[0]!
      expect(call.method).toBe("POST")
      expect(JSON.parse(call.body!)).toEqual({ approvalId: "apr_stop", expectedVersion: 3 })
    } finally {
      await h.close()
    }
  })

  it("never calls the service when a stop's approval is refused", async () => {
    const h = await harness({ callerSessionId: "parent", approval: "already_consumed" })
    try {
      const result = await h.client.callTool({
        name: "site_stop",
        arguments: { approvalId: "apr_stop", siteId: SITE_ID, expectedVersion: 1 },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("approval_already_consumed")
      expect(h.calls).toHaveLength(0)
    } finally {
      await h.close()
    }
  })

  it("reports already_stopped as an error, and sends the approval with the stop", async () => {
    const h = await harness({
      callerSessionId: "parent",
      respond: call =>
        call.url.endsWith("/stop")
          ? { status: 409, body: { error: { code: "already_stopped", message: "already stopped" } } }
          : { status: 200, body: { site: siteBody() } },
    })
    try {
      const stopped = await h.client.callTool({
        name: "site_stop",
        arguments: { approvalId: "apr_stop", siteId: SITE_ID, expectedVersion: 1 },
      })
      expect(isError(stopped)).toBe(true)
      expect(textOf(stopped)).toContain("already_stopped")
      expect(h.calls).toHaveLength(1)
    } finally {
      await h.close()
    }
  })

  it("refuses a site id that is not the service's own shape", async () => {
    const h = await harness({ callerSessionId: "parent" })
    try {
      const result = await h.client.callTool({
        name: "site_stop",
        arguments: { approvalId: "apr_stop", siteId: "acme-demo", expectedVersion: 1 },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("invalid_site")
      expect(h.calls).toHaveLength(0)
    } finally {
      await h.close()
    }
  })
})

// ── the vocabulary ────────────────────────────────────────────────────

describe("site vocabulary", () => {
  it("accepts the documented slug shape and refuses the names a host keeps", () => {
    expect(isValidSlug("association-du-club")).toBe(true)
    expect(isValidSlug("demo2")).toBe(true)
    expect(isValidSlug("www")).toBe(false)
    expect(isValidSlug("admin")).toBe(false)
    expect(isValidSlug("_internal")).toBe(false)
    expect(isValidSlug("Upper")).toBe(false)
    expect(isValidSlug("-lead")).toBe(false)
    expect(isValidSlug("a".repeat(64))).toBe(false)
    expect(isValidSlug("has/slash")).toBe(false)
  })

  it("keeps the second site id distinct from the first", () => {
    expect(OTHER_SITE_ID).not.toBe(SITE_ID)
    expect(OTHER_SITE_ID).toMatch(/^s_[0-9a-f]{20}$/)
  })
})
