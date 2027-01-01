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
import {
  SITE_PUBLISH_TARGET,
  SITE_STOP_TARGET,
  describeRequestableTarget,
} from "../approvals/requestable-targets.js"
import { ApprovalError, type ApprovalRequester } from "../approvals/types.js"
import type { FetchLike } from "../remote-providers/cloudflare-api.js"
import type { SessionsRegistry } from "../sessions/types.js"
import { archiveSourceTree, buildArchive, digestOf, resolveConfinedSource } from "../sites/archive.js"
import { resolveSiteProvider, type SiteProviderHandle } from "../sites/adapters.js"
import { registerSiteTools } from "../sites/tools.js"
import { SiteError, assertSlug, isValidSlug } from "../sites/types.js"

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
  redirect?: string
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
  /** Makes the provider's bearer resolution fail, to prove what runs first. */
  tokenFailure?: string
}

function provider(baseUrl: string, apiKey: string, tokenFailure?: string): SiteProviderHandle {
  return {
    slug: "sites-http",
    name: "HTTP hosting service",
    version: "1",
    description: "test provider",
    requiresSetup: true,
    authRequired: true,
    config: { baseUrl, apiKey },
    authMode: "apiKey",
    setupFields: [],
    authHint: () => "a stored apiKey",
    check: async () => true,
    token: async () => {
      if (tokenFailure !== undefined) throw new SiteError("unauthenticated", tokenFailure)
      return apiKey
    },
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
      ...(init?.redirect !== undefined ? { redirect: init.redirect } : {}),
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
    resolveProvider: async () => provider(baseUrl, apiKey, options.tokenFailure),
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

  it.each([
    ["lib/.aws", "an AWS configuration and its keys"],
    ["lib/.config", "a user configuration directory"],
  ])("refuses %s under a sub-directory, and says which list refused it", async (relative, why) => {
    const name = relative.split("/")[1]!
    await mkdir(join(root, "lib", name), { recursive: true })
    const h = await harness({ callerSessionId: "parent" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      const said = textOf(result)
      expect(said).toContain("archive_unsafe")
      // The REASON, not merely a refusal: a case that still passes once the name
      // is dropped from the list would be testing some other refusal.
      expect(said).toContain(JSON.stringify(relative))
      expect(said).toContain(why)
      expect(h.calls).toHaveLength(0)
    } finally {
      await rm(join(root, "lib"), { recursive: true, force: true })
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
    table.parent = { ...table.parent!, remote: true, sandboxId: "sbx_1" }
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
      table.parent = { ...table.parent!, cwd: fakeHome }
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
      table.parent = { ...table.parent!, cwd: tmpdir() }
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

  it("publishes to the account's own address when the slug is empty", async () => {
    const h = await harness({ callerSessionId: "parent" })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, slug: "", sourceDir: root },
      })
      expect(isError(result)).toBe(false)
      const body = JSON.parse(h.calls[0]!.body!) as Record<string, unknown>
      // Empty is a value the service must receive, not a field to leave out.
      expect(body.slug).toBe("")
      expect(h.consumed[0]!.payload).toMatchObject({ slug: "", action: "create", expectedVersion: 0 })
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

  it.each([
    ["été.txt"],
    ["mon fichier.txt"],
    ["_app/x.js"],
    [".well-known/x.txt"],
    ["a/[id].js"],
  ])("refuses the path %j with the packer's own character rule", path => {
    // A person must not approve a package the receiving packer will reject.
    expect(() => buildArchive([{ path, content: new Uint8Array([1]) }])).toThrow(
      /characters a package may not carry/,
    )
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

  it("caps a slug at 40 characters, both sides of the limit", () => {
    expect(isValidSlug("a".repeat(40))).toBe(true)
    expect(isValidSlug("a".repeat(41))).toBe(false)
    expect(() => assertSlug("a".repeat(41))).toThrow(/40/)
  })

  it("accepts a one-character slug, which the description promises", () => {
    expect(isValidSlug("a")).toBe(true)
    expect(isValidSlug("7")).toBe(true)
    expect(assertSlug("a")).toBe("a")
    // One character is a name; the hyphens on either side of a name are not.
    expect(isValidSlug("a-")).toBe(false)
    expect(isValidSlug("-a")).toBe(false)
    // A one-character slug reaches the card too, not just the validator.
    expect(() =>
      describeRequestableTarget(SITE_PUBLISH_TARGET, {
        action: "create",
        slug: "a",
        expectedVersion: 0,
        digest: FIXED_DIGEST,
        entry: "server.mjs",
        port: 8080,
      }),
    ).not.toThrow()
  })

  it("refuses an accent, a space, and a name that starts in a dot or a dash", () => {
    const refused = ["café-du-club", "club du port", "a".repeat(41), ".hidden", "_internal", "-lead", "trailing-"]
    for (const slug of refused) expect(isValidSlug(slug)).toBe(false)
    // The one that must pass: ASCII, hyphen in the middle, nothing else.
    expect(isValidSlug("club-du-port")).toBe(true)
    expect(() => assertSlug("café-du-club")).toThrow(/refused as written, never corrected/)
  })

  it("accepts an empty slug: an account's first site may take its own address", () => {
    expect(isValidSlug("")).toBe(true)
    expect(assertSlug("")).toBe("")
  })

  it("refuses a slug that the card schema would also refuse", () => {
    const base = { action: "create" as const, expectedVersion: 0, digest: FIXED_DIGEST, entry: "server.mjs", port: 8080 }
    expect(() => describeRequestableTarget(SITE_PUBLISH_TARGET, { ...base, slug: "a".repeat(41) })).toThrow()
    expect(() =>
      describeRequestableTarget(SITE_PUBLISH_TARGET, { ...base, slug: "café-du-club" }),
    ).toThrow()
  })

  it("keeps the second site id distinct from the first", () => {
    expect(OTHER_SITE_ID).not.toBe(SITE_ID)
    expect(OTHER_SITE_ID).toMatch(/^s_[0-9a-f]{20}$/)
  })
})

// ── the card must describe the act (review A3) ────────────────────────

describe("action:site:publish refuses a card whose action and version disagree", () => {
  const base = { action: "create" as const, slug: "demo", digest: FIXED_DIGEST, entry: "server.mjs", port: 8080 }

  it("accepts a creation at version 0", () => {
    expect(() => describeRequestableTarget(SITE_PUBLISH_TARGET, { ...base, expectedVersion: 0 })).not.toThrow()
  })

  it("accepts a replacement at version 1 or more", () => {
    expect(() =>
      describeRequestableTarget(SITE_PUBLISH_TARGET, { ...base, action: "replace", expectedVersion: 1 }),
    ).not.toThrow()
  })

  it("refuses a creation at a version that is not 0", () => {
    expect(() => describeRequestableTarget(SITE_PUBLISH_TARGET, { ...base, expectedVersion: 5 })).toThrow(
      /create expects version 0/,
    )
  })

  it("refuses a replacement at version 0", () => {
    expect(() =>
      describeRequestableTarget(SITE_PUBLISH_TARGET, { ...base, action: "replace", expectedVersion: 0 }),
    ).toThrow(/replace expects 1 or more/)
  })

  it("refuses a name a host keeps for itself, whoever describes the card", () => {
    for (const slug of ["www", "admin", "api", "mail"]) {
      expect(() =>
        describeRequestableTarget(SITE_PUBLISH_TARGET, { ...base, slug, expectedVersion: 0 }),
      ).toThrow(/names a host keeps for itself/)
    }
  })

  it("says the address, not empty quotes, when the slug is empty", () => {
    const card = describeRequestableTarget(SITE_PUBLISH_TARGET, { ...base, slug: "", expectedVersion: 0 })
    expect(card.title).toContain("the account's own address")
    expect(card.title).not.toContain('""')
    expect(JSON.stringify(card.preview)).toContain("the account's own address")
    const replaced = describeRequestableTarget(SITE_PUBLISH_TARGET, {
      ...base,
      slug: "",
      action: "replace",
      expectedVersion: 3,
    })
    expect(replaced.title).toContain("the site at the account's own address")
  })
})

// ── what a package may not carry, in the review's own cases ───────────

describe("the package refuses the credential files a brain could reach", () => {
  it("refuses the four private-key names, and nothing that merely starts with id_", () => {
    for (const name of ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "ID_ED25519"]) {
      expect(() => buildArchive([{ path: name, content: new Uint8Array([1]) }])).toThrow(/SSH private key/)
    }
    expect(() => buildArchive([{ path: "id_map.js", content: new Uint8Array([1]) }])).not.toThrow()
  })

  it.each([
    ["ID_RSA", "file"],
    [".Netrc", "file"],
    [".ENV", "file"],
    ["prod.PEM", "file"],
  ] as const)("refuses %s (matched case-insensitively)", async (name, kind) => {
    if (kind === "file") await writeFile(join(root, name), "secret\n")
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

  it("refuses a source inside the daemon's own home, or one that contains it", async () => {
    const daemonHome = await mkdtemp(join(tmpdir(), "site-daemon-home-"))
    const userHome = await mkdtemp(join(tmpdir(), "site-user-home-"))
    const project = await mkdtemp(join(tmpdir(), "site-project-"))
    try {
      await mkdir(join(daemonHome, "site-creds"), { recursive: true })
      await writeFile(join(daemonHome, "site-creds", "sites-http.json"), "{}\n")
      // A source inside the daemon home.
      await expect(
        resolveConfinedSource(join(daemonHome, "site-creds"), { cwd: daemonHome }, userHome, daemonHome),
      ).rejects.toThrow(/daemon's own home/)
      // A source that contains it.
      await expect(
        resolveConfinedSource(join(daemonHome, ".."), { cwd: join(daemonHome, "..") }, userHome, daemonHome),
      ).rejects.toThrow(/daemon's own home/)
      // A plain project directory is accepted.
      await expect(
        resolveConfinedSource(project, { cwd: project }, userHome, daemonHome),
      ).resolves.toBeTruthy()
    } finally {
      await rm(daemonHome, { recursive: true, force: true })
      await rm(userHome, { recursive: true, force: true })
      await rm(project, { recursive: true, force: true })
    }
  })
})

// ── the host's own guard, and the test that keeps it honest ───────────

describe("site_publish: the host's own guard judges the source first", () => {
  it("refuses a source under the agentproto home, and names the host's rule", async () => {
    const home = await mkdtemp(join(tmpdir(), "site-guard-home-"))
    const previous = process.env.AGENTPROTO_HOME
    const previousRegistry = registry
    try {
      // A folder under the daemon's home that no reading tool may take whole.
      const site = join(home, "creds", "site")
      await mkdir(site, { recursive: true })
      await writeFile(join(site, "server.mjs"), "console.log(1)\n")
      process.env.AGENTPROTO_HOME = home
      registry = { get: () => ({ id: "parent", cwd: site }) } as unknown as Pick<SessionsRegistry, "get">
      const h = await harness({ callerSessionId: "parent" })
      try {
        const result = await h.client.callTool({
          name: "site_publish",
          arguments: { ...PUBLISH_ARGS, sourceDir: site },
        })
        expect(isError(result)).toBe(true)
        const said = textOf(result)
        expect(said).toContain("archive_unsafe")
        // The guard's own words. Drop the guard and the confinement answers
        // instead (`source_outside_session`), so this case goes red.
        expect(said).toContain("secret of this host")
        expect(h.calls).toHaveLength(0)
      } finally {
        await h.close()
      }
    } finally {
      registry = previousRegistry
      if (previous === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = previous
      await rm(home, { recursive: true, force: true })
    }
  })
})

// ── a redirect is never followed (review A5) ──────────────────────────

describe("the client never follows a redirect", () => {
  it("asks the transport to turn a redirect into an error", async () => {
    const h = await harness({ callerSessionId: "parent" })
    try {
      await h.client.callTool({ name: "site_status", arguments: { siteId: SITE_ID } })
      expect(h.calls[0]!.redirect).toBe("error")
    } finally {
      await h.close()
    }
  })
})

// ── the bearer reused from a tunnel session (review A6) ───────────────

describe("the bearer can be reused from a tunnel session, and is checked first", () => {
  const b64 = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url")
  const jwt = (claims: object): string => `header.${b64(claims)}.signature`

  function memoryCreds(creds: Record<string, string> | null) {
    return {
      read: async () => creds,
      write: async () => {},
      exists: async () => creds !== null,
    }
  }

  async function withSession(
    session: object | null,
    creds: Record<string, string>,
  ): Promise<{ home: string; token: () => Promise<string> }> {
    const home = await mkdtemp(join(tmpdir(), "site-session-home-"))
    if (session !== null) {
      await mkdir(join(home, "tunnel-sessions"), { recursive: true })
      await writeFile(join(home, "tunnel-sessions", "cloudflare-provisioned.json"), JSON.stringify(session))
    }
    const handle = await resolveSiteProvider({ home, credsStore: memoryCreds(creds) })
    return { home, token: () => handle.token() }
  }

  const creds = {
    baseUrl: "https://host.example.com",
    sessionFrom: "tunnel:cloudflare-provisioned",
    oidcIssuer: "https://auth.example.com",
    oidcClientId: "client-1",
  }

  it("uses the session's access token when issuer and client match", async () => {
    const token = jwt({ iss: "https://auth.example.com", aud: "client-1" })
    const { home, token: read } = await withSession(
      { accessToken: token, expiresAt: Date.now() + 3_600_000 },
      creds,
    )
    try {
      expect(await read()).toBe(token)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("refuses a session issued by another issuer", async () => {
    const token = jwt({ iss: "https://other.example.com", aud: "client-1" })
    const { home, token: read } = await withSession(
      { accessToken: token, expiresAt: Date.now() + 3_600_000 },
      creds,
    )
    try {
      await expect(read()).rejects.toThrow(
        /was issued by iss https:\/\/other\.example\.com, but this provider expects iss https:\/\/auth\.example\.com/,
      )
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("refuses an audience that does not contain the expected one, and names both", async () => {
    const token = jwt({ iss: "https://auth.example.com", aud: "someone-else" })
    const { home, token: read } = await withSession(
      { accessToken: token, expiresAt: Date.now() + 3_600_000 },
      creds,
    )
    try {
      await expect(read()).rejects.toThrow(/carries aud someone-else/)
      await expect(read()).rejects.toThrow(/this provider expects \(client-1\)/)
      // The two ways out are settings, not code, and the refusal says so.
      await expect(read()).rejects.toThrow(/service must accept one of them as an audience/)
      await expect(read()).rejects.toThrow(/neither is a code change/)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("accepts an audience the configuration names instead of the client id", async () => {
    const token = jwt({ iss: "https://auth.example.com", aud: ["client-1", "aud-configured"] })
    const { home, token: read } = await withSession(
      { accessToken: token, expiresAt: Date.now() + 3_600_000 },
      { ...creds, oidcAudience: "client-2 aud-configured" },
    )
    try {
      expect(await read()).toBe(token)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("refuses an expired token, naming when it expired", async () => {
    const token = jwt({ iss: "https://auth.example.com", aud: "client-1", exp: 1_700_000_000 })
    const { home, token: read } = await withSession(
      { accessToken: token, expiresAt: Date.now() + 3_600_000 },
      creds,
    )
    try {
      await expect(read()).rejects.toThrow(/expired at 2023-11-14T22:13:20\.000Z/)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("refuses an opaque value it cannot check, rather than spending it blind", async () => {
    const { home, token: read } = await withSession(
      { accessToken: "not-a-signed-token", expiresAt: Date.now() + 3_600_000 },
      creds,
    )
    try {
      await expect(read()).rejects.toThrow(/not a readable signed token/)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("names the session it looked for, and not where this machine keeps it", async () => {
    const { home, token: read } = await withSession(null, creds)
    try {
      const err = (await read().catch((e: unknown) => e)) as Error
      expect(err.message).toMatch(/nothing is stored at .*tunnel-sessions.*\.json/)
      // A full path in an error says more about this machine than it needs to.
      expect(err.message).not.toContain(home)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("refuses a sessionFrom that is not tunnel:<slug>", async () => {
    const home = await mkdtemp(join(tmpdir(), "site-session-home-"))
    try {
      const handle = await resolveSiteProvider({
        home,
        credsStore: memoryCreds({ ...creds, sessionFrom: "somewhere" }),
      })
      await expect(handle.token()).rejects.toThrow(/tunnel:<slug>/)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})

// ── the bearer is resolved before the card is spent ───────────────────

describe("a bearer that cannot be resolved costs nobody their approval", () => {
  it("refuses a publish before consuming, and stays off the network", async () => {
    const h = await harness({
      callerSessionId: "parent",
      tokenFailure: "the token was issued by iss https://other.example.com, but this provider expects iss https://auth.example.com",
    })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      expect(textOf(result)).toContain("https://auth.example.com")
      // Neither the approvals engine nor the service was touched.
      expect(h.events).not.toContain("consume")
      expect(h.consumed).toHaveLength(0)
      expect(h.calls).toHaveLength(0)
    } finally {
      await h.close()
    }
  })

  it("refuses a stop before consuming, and stays off the network", async () => {
    const h = await harness({ callerSessionId: "parent", tokenFailure: "no token at all" })
    try {
      const result = await h.client.callTool({
        name: "site_stop",
        arguments: { approvalId: "apr_stop", siteId: SITE_ID, expectedVersion: 3, sessionId: "parent" },
      })
      expect(isError(result)).toBe(true)
      expect(h.consumed).toHaveLength(0)
      expect(h.calls).toHaveLength(0)
    } finally {
      await h.close()
    }
  })
})

// ── what a 401 says (review A6) ───────────────────────────────────────

describe("a 401 names the configuration in play", () => {
  it("says which auth mode the provider uses, without a value", async () => {
    const h = await harness({
      callerSessionId: "parent",
      respond: () => ({ status: 401, body: { error: { code: "unauthenticated", message: "" } } }),
    })
    try {
      const result = await h.client.callTool({
        name: "site_publish",
        arguments: { ...PUBLISH_ARGS, sourceDir: root },
      })
      expect(isError(result)).toBe(true)
      const text = textOf(result)
      expect(text).toContain("unauthenticated")
      expect(text).toContain("stored apiKey")
      expect(text).not.toContain("key-1")
    } finally {
      await h.close()
    }
  })
})
