/**
 * MCP Skills extension (beta) on the modern era of `/mcp`: `skills/list`,
 * `skills/get` and `skill://` reads through `resources/read`, served from the
 * imported-skills registry only. Fixtures under `fixtures/mcp-skills-ext-beta/`
 * pin the wire shapes; bump their version tag when the extension changes.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, mkdir, rm, symlink, writeFile, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { startHttpServer } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import { MODERN_PROTOCOL_VERSION } from "../mcp-modern/index.js"
import { loadAgentManifestDefaults } from "../spawn/agent-manifest.js"
import { aip53SkillFilter, createSkillsCatalog, registerServedSkills } from "../mcp-modern/skills.js"
import { importSkill, resyncImportedSkill, loadImportedSkills, saveImportedSkills } from "../skill-imports.js"

type Json = Record<string, any>

const META = {
  "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "skills-test", version: "0.0.1" },
  "io.modelcontextprotocol/clientCapabilities": {},
}
const EXT = "io.modelcontextprotocol/skills"
const fixture = async (name: string): Promise<Json> =>
  (JSON.parse(await readFile(new URL(`./fixtures/mcp-skills-ext-beta/${name}`, import.meta.url), "utf8")) as Json).result
const keys = (o: Json): string[] => Object.keys(o).filter(k => k !== "_meta").sort()
const sha = (b: Uint8Array | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`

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

async function writeSkill(dir: string, name: string, extraFm = "", files: Record<string, string | Buffer> = {}, body = "Body.\n") {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Skill ${name}\n${extraFm}---\n${body}`)
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(join(dir, rel, ".."), { recursive: true })
    await writeFile(join(dir, rel), content)
  }
}

describe("MCP Skills extension on /mcp (modern era)", () => {
  let work = ""
  let registryPath = ""
  let root = ""
  let port = 0
  let stop: () => Promise<void> = async () => {}
  let skillsEnabled = true
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x01])
  const url = () => `http://127.0.0.1:${port}/mcp`

  async function rpc(method: string, params: Json = {}, headers: Record<string, string> = {}): Promise<{ status: number; json: Json }> {
    const res = await fetch(url(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
        "mcp-method": method,
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
    })
    return { status: res.status, json: JSON.parse(await res.text()) as Json }
  }
  const read = (uri: string) => rpc("resources/read", { uri }, { "mcp-name": uri })

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), "mcp-skills-"))
    registryPath = join(work, "imported-skills.json")
    root = join(work, "skills")
    const paths = { registryPath, root }
    await writeSkill(join(work, "src-alpha"), "alpha", "license: MIT\nmetadata:\n  tier: beta\n", {
      "assets/logo.bin": binary,
      "docs/guide.md": "# Guide\n",
      "nested/SKILL.md": "---\nname: nested\ndescription: inner\n---\ninner\n",
    }, "Alpha body.\n")
    await writeSkill(join(work, "src-beta"), "beta")
    await importSkill({ sourcePath: join(work, "src-alpha"), alias: "alpha-display", access: "read" }, paths)
    await importSkill({ sourcePath: join(work, "src-beta"), access: "read" }, paths)

    port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "skills-test", version: "1.0.0" })).server,
      mcpModern: {
        enabled: true,
        extensions: {},
        decorateServer: async server => {
          if (skillsEnabled) await registerServedSkills(server, paths)
        },
      },
      conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
      events: createRuntimeEvents(),
      heartbeat: { start() {}, stop() {}, async fireNow() {} },
      meta: { workspace: process.cwd(), registered: [] },
    })
    stop = () => http.stop()
  })

  afterAll(async () => {
    await stop()
    await rm(work, { recursive: true, force: true })
  })

  it("announces the extension and the resources capability in server/discover", async () => {
    const r = await rpc("server/discover")
    expect(r.status).toBe(200)
    expect(r.json.result.capabilities.extensions[EXT]).toEqual({})
    expect(r.json.result.capabilities.resources).toBeDefined()
  })

  it("lists skills by NAME with the exact result shape, frontmatter verbatim, raw-byte digests", async () => {
    const r = await rpc("skills/list")
    expect(r.status).toBe(200)
    const result = r.json.result
    expect(result.resultType).toBe("complete")
    expect(result.ttlMs).toBe(0)
    expect(result.cacheScope).toBe("private")
    expect(result.nextCursor).toBeUndefined()
    const alpha = result.skills.find((s: Json) => s.frontmatter.name === "alpha")
    expect(alpha.uri).toBe("skill://alpha/SKILL.md") // the name, never the alias
    expect(JSON.stringify(result)).not.toContain("alpha-display")
    expect(alpha.frontmatter).toEqual({ name: "alpha", description: "Skill alpha", license: "MIT", metadata: { tier: "beta" } })
    const byUri = Object.fromEntries(alpha.resources.map((x: Json) => [x.uri, x]))
    expect(Object.keys(byUri).sort()).toEqual([
      "skill://alpha/SKILL.md",
      "skill://alpha/assets/logo.bin",
      "skill://alpha/docs/guide.md",
      "skill://alpha/nested/SKILL.md",
    ])
    const raw = await readFile(join(root, "alpha", "assets", "logo.bin"))
    expect(byUri["skill://alpha/assets/logo.bin"]).toEqual({ uri: "skill://alpha/assets/logo.bin", digest: sha(raw), size: raw.length })
    const md = await readFile(join(root, "alpha", "SKILL.md"))
    expect(byUri["skill://alpha/SKILL.md"].digest).toBe(sha(md))
  })

  it("matches the versioned beta fixtures (key sets of result, skill, resource)", async () => {
    const list = (await rpc("skills/list")).json.result
    const fixtureList = await fixture("skills-list-result.json")
    expect(keys(list)).toEqual(keys(fixtureList))
    expect(keys(list.skills[0])).toEqual(keys(fixtureList.skills[0]))
    expect(keys(list.skills[0].resources[0])).toEqual(keys(fixtureList.skills[0].resources[0]))
    const get = (await rpc("skills/get", { uri: "skill://beta/SKILL.md" })).json.result
    const fixtureGet = await fixture("skills-get-result.json")
    expect(keys(get)).toEqual(keys(fixtureGet))
    expect(keys(get.skill)).toEqual(keys(fixtureGet.skill))
  })

  it("skills/get answers {skill, ttlMs, cacheScope}, not the flat skill", async () => {
    const r = await rpc("skills/get", { uri: "skill://beta/SKILL.md" })
    expect(r.status).toBe(200)
    expect(r.json.result.skill.uri).toBe("skill://beta/SKILL.md")
    expect(r.json.result.skill.frontmatter.name).toBe("beta")
    expect(r.json.result).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" })
    expect(r.json.result.uri).toBeUndefined()
  })

  it("reads SKILL.md as exact text and a binary file as base64", async () => {
    const md = await readFile(join(root, "alpha", "SKILL.md"), "utf8")
    const t = await read("skill://alpha/SKILL.md")
    expect(t.status).toBe(200)
    expect(t.json.result.contents).toEqual([{ uri: "skill://alpha/SKILL.md", mimeType: "text/markdown", text: md }])
    expect(t.json.result).toMatchObject({ ttlMs: 0, cacheScope: "private" })
    const b = await read("skill://alpha/assets/logo.bin")
    const [content] = b.json.result.contents
    expect(content.text).toBeUndefined()
    expect(Buffer.from(content.blob, "base64").equals(binary)).toBe(true)
    expect(sha(Buffer.from(content.blob, "base64"))).toBe(
      (await rpc("skills/get", { uri: "skill://alpha/SKILL.md" })).json.result.skill.resources.find((x: Json) => x.uri.endsWith("logo.bin")).digest,
    )
  })

  it("refuses traversal, unlisted files and an escaping symlink with -32602 before reading", async () => {
    await writeFile(join(work, "outside.txt"), "secret")
    await symlink(join(work, "outside.txt"), join(root, "alpha", "leak.txt"))
    for (const uri of [
      "skill://alpha/%2e%2e/beta/SKILL.md",
      "skill://alpha/docs%2f..%2f..%2fbeta/SKILL.md",
      "skill://alpha/not-listed.txt",
      "skill://alpha/leak.txt",
      "skill://ghost/SKILL.md",
      // The scheme is case-insensitive: an uppercase one is still a Skills read, refused the same way.
      "SKILL://alpha/not-listed.txt",
    ]) {
      const r = await read(uri)
      expect(r.json.error?.code, uri).toBe(-32602)
      // AIP-77 "Error mapping": -32602 is HTTP 400 on the modern era.
      expect(r.status, uri).toBe(400)
    }
    const list = await rpc("skills/list")
    const alpha = list.json.result.skills.find((s: Json) => s.frontmatter.name === "alpha")
    expect(alpha.resources.some((x: Json) => x.uri.endsWith("leak.txt"))).toBe(false)
    for (const uri of ["skill://alpha/../beta/SKILL.md", "skill://alpha/docs/guide.md"]) {
      const r = await rpc("skills/get", { uri })
      expect(r.json.error.code, uri).toBe(-32602)
      expect(r.status, uri).toBe(400)
    }
  })

  it("keeps the served digest until skill_resync, then changes it", async () => {
    const digestOf = async () =>
      (await rpc("skills/get", { uri: "skill://beta/SKILL.md" })).json.result.skill.resources[0].digest as string
    const before = await digestOf()
    await writeFile(join(work, "src-beta", "SKILL.md"), "---\nname: beta\ndescription: Skill beta\n---\nChanged.\n")
    expect(await digestOf()).toBe(before)
    await resyncImportedSkill("beta", { registryPath, root })
    const after = await digestOf()
    expect(after).not.toBe(before)
    const text = (await read("skill://beta/SKILL.md")).json.result.contents[0].text as string
    expect(sha(text)).toBe(after)
  })

  it("does not serve or announce the extension when switched off", async () => {
    skillsEnabled = false
    try {
      const d = await rpc("server/discover")
      expect(d.json.result.capabilities.extensions?.[EXT]).toBeUndefined()
      const r = await rpc("skills/list")
      expect(r.status).toBe(404)
      expect(r.json.error.code).toBe(-32601)
    } finally {
      skillsEnabled = true
    }
  })

  it("does not mount on the legacy 2025-11-25 era", async () => {
    const res = await fetch(url(), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "legacy", version: "0" } },
      }),
    })
    const text = await res.text()
    expect(text).not.toContain(EXT)
  })
})

describe("skills catalog (unit)", () => {
  let work = ""
  const paths = () => ({ registryPath: join(work, "r.json"), root: join(work, "skills") })

  async function setup(names: string[], files: Record<string, string> = {}, access?: "read" | "write" | "approve") {
    work = await mkdtemp(join(tmpdir(), "mcp-skills-unit-"))
    for (const n of names) {
      await writeSkill(join(work, `src-${n}`), n, "", files)
      await importSkill({ sourcePath: join(work, `src-${n}`), ...(access ? { access } : {}) }, paths())
    }
  }
  const cleanup = async () => rm(work, { recursive: true, force: true })

  it("paginates with an opaque cursor, stable order, no cursor at the end", async () => {
    await setup(["a1", "b2", "c3"])
    try {
      const catalog = createSkillsCatalog({ ...paths(), pageSize: 2 })
      const first = (await catalog.list({})) as Json
      expect(first.skills).toHaveLength(2)
      expect(typeof first.nextCursor).toBe("string")
      const second = (await catalog.list({ cursor: first.nextCursor })) as Json
      expect(second.skills).toHaveLength(1)
      expect(second.nextCursor).toBeUndefined()
      expect([...first.skills, ...second.skills].map((s: Json) => s.frontmatter.name)).toEqual(["a1", "b2", "c3"])
      await expect(catalog.list({ cursor: "!!" })).rejects.toMatchObject({ code: -32602 })
    } finally {
      await cleanup()
    }
  })

  it("does not serve a skill above the file ceiling and says why", async () => {
    await setup(["big"], { "f1.txt": "1", "f2.txt": "2", "f3.txt": "3" })
    try {
      const catalog = createSkillsCatalog({ ...paths(), maxFiles: 3 })
      expect(((await catalog.list({})) as Json).skills).toEqual([])
      await expect(catalog.get({ uri: "skill://big/SKILL.md" })).rejects.toThrow(/more than 3 files/)
      expect((await catalog.unservable())[0]).toMatchObject({ id: "big" })
      const bytes = createSkillsCatalog({ ...paths(), maxBytes: 5 })
      await expect(bytes.get({ uri: "skill://big/SKILL.md" })).rejects.toThrow(/bytes/)
    } finally {
      await cleanup()
    }
  })

  it("serves a name once when the registry holds two entries with it", async () => {
    await setup(["twin"])
    try {
      const config = await loadImportedSkills(paths().registryPath)
      await saveImportedSkills({ ...config, imports: [config.imports[0]!, { ...config.imports[0]!, alias: "twin-2" }] }, paths().registryPath)
      const catalog = createSkillsCatalog(paths())
      expect(((await catalog.list({})) as Json).skills).toHaveLength(1)
      expect(await catalog.unservable()).toEqual([{ id: "twin", reason: expect.stringContaining("duplicate") }])
    } finally {
      await cleanup()
    }
  })

  it("lists nothing when the registry is empty", async () => {
    work = await mkdtemp(join(tmpdir(), "mcp-skills-unit-"))
    try {
      expect(await createSkillsCatalog(paths()).list({})).toEqual({ skills: [] })
    } finally {
      await cleanup()
    }
  })

  it("announces no skill-file resource template when no skill is present", async () => {
    work = await mkdtemp(join(tmpdir(), "mcp-skills-unit-"))
    try {
      const server = new McpServer({ name: "empty-skills", version: "0" })
      await registerServedSkills(server, paths())
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await server.connect(serverTransport)
      const client = new Client({ name: "empty-skills-client", version: "0" })
      await client.connect(clientTransport)
      try {
        const caps = client.getServerCapabilities() as { extensions?: Record<string, unknown>; resources?: unknown } | undefined
        expect(caps?.extensions?.[EXT]).toEqual({})
        expect(caps?.resources).toBeUndefined()
      } finally {
        await client.close()
        await server.close()
      }
    } finally {
      await cleanup()
    }
  })

  it("keeps registering skills without failing the request when the registry is unreadable", async () => {
    work = await mkdtemp(join(tmpdir(), "mcp-skills-unit-"))
    try {
      await writeFile(join(work, "r.json"), "{not valid json")
      const server = new McpServer({ name: "broken-skills", version: "0" })
      await expect(registerServedSkills(server, paths())).resolves.toBeDefined()
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await server.connect(serverTransport)
      const client = new Client({ name: "broken-skills-client", version: "0" })
      await client.connect(clientTransport)
      try {
        const caps = client.getServerCapabilities() as { extensions?: Record<string, unknown> } | undefined
        expect(caps?.extensions?.[EXT]).toEqual({})
      } finally {
        await client.close()
        await server.close()
      }
    } finally {
      await cleanup()
    }
  })

  it("announces the extension and the skill-file template when a skill is present", async () => {
    await setup(["open"])
    try {
      const server = new McpServer({ name: "one-skill", version: "0" })
      await registerServedSkills(server, paths())
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await server.connect(serverTransport)
      const client = new Client({ name: "one-skill-client", version: "0" })
      await client.connect(clientTransport)
      try {
        const caps = client.getServerCapabilities() as { extensions?: Record<string, unknown> } | undefined
        expect(caps?.extensions?.[EXT]).toEqual({})
        const templates = (await client.listResourceTemplates()).resourceTemplates
        expect(templates.map(t => t.uriTemplate)).toContain("skill://{name}/{+path}")
      } finally {
        await client.close()
        await server.close()
      }
    } finally {
      await cleanup()
    }
  })

  describe("per-caller filter (AIP-53 access classes)", () => {
    const optedIn = { sessionId: "s-writer", optIn: ["skill.secret"] }
    const plain = { sessionId: "s-plain", optIn: [] as string[] }
    const names = (r: Json) => r.skills.map((s: Json) => s.frontmatter.name)

    async function rig() {
      work = await mkdtemp(join(tmpdir(), "mcp-skills-unit-"))
      for (const [n, access] of [["open", "read"], ["secret", "write"], ["gate", "approve"], ["unset", undefined]] as const) {
        await writeSkill(join(work, `src-${n}`), n, "", { "extra.md": `extra of ${n}` })
        await importSkill({ sourcePath: join(work, `src-${n}`), ...(access ? { access } : {}) }, paths())
      }
      const catalogFor = (caller?: { sessionId: string; optIn?: string[] | undefined }) => createSkillsCatalog({ ...paths(), callerFilter: aip53SkillFilter, ...(caller ? { caller } : {}) })
      return catalogFor
    }

    it("lists different skills for two agents with different rights; nothing without opt-in", async () => {
      const catalogFor = await rig()
      try {
        expect(names((await catalogFor(plain).list({})) as Json)).toEqual(["open", "unset"])
        expect(names((await catalogFor(optedIn).list({})) as Json)).toEqual(["open", "secret", "unset"])
        expect(names((await catalogFor().list({})) as Json)).toEqual(["open", "unset"])
        const both = { sessionId: "s-both", optIn: ["skill.secret", "skill.gate"] }
        expect(names((await catalogFor(both).list({})) as Json)).toEqual(["open", "secret", "gate", "unset"])
      } finally {
        await cleanup()
      }
    })

    it("treats a skill with no access class as read, and lets a session deny grant hide any skill", async () => {
      const catalogFor = await rig()
      try {
        const unsetUri = "skill://unset/SKILL.md"
        expect(((await catalogFor(plain).get({ uri: unsetUri })) as Json).skill.frontmatter.name).toBe("unset")
        expect(((await catalogFor().get({ uri: unsetUri })) as Json).skill.frontmatter.name).toBe("unset")
        const deny = (name: string) => [{ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${name}` }] }] as never
        const denied = createSkillsCatalog({ ...paths(), callerFilter: aip53SkillFilter, caller: { sessionId: "s-deny", optIn: ["skill.secret"], denyGrants: deny("skill.secret") } })
        expect(names((await denied.list({})) as Json)).toEqual(["open", "unset"])
        await expect(denied.get({ uri: "skill://secret/SKILL.md" })).rejects.toThrow(/unknown skill/)
        const deniedRead = createSkillsCatalog({ ...paths(), callerFilter: aip53SkillFilter, caller: { sessionId: "s-deny2", denyGrants: deny("skill.open") } })
        expect(names((await deniedRead.list({})) as Json)).toEqual(["unset"])
      } finally {
        await cleanup()
      }
    })

    it("refuses get and read of a hidden skill exactly like an unknown one", async () => {
      const catalogFor = await rig()
      try {
        const plainCatalog = catalogFor(plain)
        const probe = async (fn: () => Promise<unknown>) => fn().then(() => undefined, (e: Error & { code?: number }) => ({ code: e.code, message: e.message }))
        const hiddenGet = await probe(() => plainCatalog.get({ uri: "skill://secret/SKILL.md" }))
        const unknownGet = await probe(() => plainCatalog.get({ uri: "skill://nope/SKILL.md" }))
        expect(hiddenGet?.code).toBe(-32602)
        expect(hiddenGet?.message.replace("secret", "X")).toBe(unknownGet?.message.replace("nope", "X"))
        for (const file of ["SKILL.md", "extra.md"]) {
          const hidden = await probe(() => plainCatalog.read(new URL(`skill://secret/${file}`)))
          const unknown = await probe(() => plainCatalog.read(new URL(`skill://nope/${file}`)))
          expect(hidden?.message.replace("secret", "X")).toBe(unknown?.message.replace("nope", "X"))
        }
        // the permitted agent reads it, and the digest is the one of the bytes
        const ok = (await catalogFor(optedIn).read(new URL("skill://secret/extra.md"))) as { text: string }
        expect(ok.text).toBe("extra of secret")
        expect(((await catalogFor(optedIn).get({ uri: "skill://secret/SKILL.md" })) as Json).skill.frontmatter.name).toBe("secret")
        expect((await catalogFor(plain).unservable()).map(u => u.id)).toEqual([])
      } finally {
        await cleanup()
      }
    })

    it("honours an opt-in written in a real AGENT.md (schema-valid allow name)", async () => {
      const catalogFor = await rig()
      try {
        const dir = join(work, ".agents", "writer")
        await mkdir(dir, { recursive: true })
        const agent = (allow: string) =>
          `---\nschema: agent/v1\nid: writer\ndescription: d\nmodel: m\ntools:\n  - kind: mcp\n    server: agentproto\n    allow: [${allow}]\n---\nBody.\n`
        await writeFile(join(dir, "AGENT.md"), agent("skill.secret"))
        const loaded = await loadAgentManifestDefaults(join(dir, "AGENT.md"), { adapter: "opencode", resolveAgentAdapter: (async () => ({}) as never) as never })
        expect(loaded.ok).toBe(true)
        const optIn = loaded.ok ? loaded.defaults.exposedToolOptIn : undefined
        expect(optIn).toEqual(["skill.secret"])
        // a skill-only opt-in leaves the agent's daemon tools whole (no gateway scoping)
        expect(loaded.ok ? loaded.defaults.tools : "x").toBeUndefined()
        expect(names((await catalogFor({ sessionId: "from-manifest", optIn }).list({})) as Json)).toEqual(["open", "secret", "unset"])
        // the old URI form is not a valid allow name: the manifest is rejected, nothing is granted
        await writeFile(join(dir, "AGENT.md"), agent("skill://secret/SKILL.md"))
        const bad = await loadAgentManifestDefaults(join(dir, "AGENT.md"), { adapter: "opencode", resolveAgentAdapter: (async () => ({}) as never) as never })
        expect(bad.ok).toBe(false)
      } finally {
        await cleanup()
      }
    })

    it("keeps the class on a re-import and on resync, clears it with null, and drops an unknown class value", async () => {
      await setup(["keep"], {}, "write")
      try {
        await importSkill({ sourcePath: join(work, "src-keep") }, paths())
        expect((await loadImportedSkills(paths().registryPath)).imports[0]?.access).toBe("write")
        await writeFile(join(work, "src-keep", "more.md"), "more")
        await resyncImportedSkill("keep", paths())
        expect((await loadImportedSkills(paths().registryPath)).imports[0]?.access).toBe("write")
        await importSkill({ sourcePath: join(work, "src-keep"), access: null }, paths())
        expect((await loadImportedSkills(paths().registryPath)).imports[0]?.access).toBeUndefined()
        await importSkill({ sourcePath: join(work, "src-keep"), access: "write" }, paths())
        const config = await loadImportedSkills(paths().registryPath)
        await saveImportedSkills({ ...config, imports: [{ ...config.imports[0]!, access: "root" as never }] }, paths().registryPath)
        expect((await loadImportedSkills(paths().registryPath)).imports[0]?.access).toBeUndefined()
      } finally {
        await cleanup()
      }
    })
  })
})

describe("MCP Skills extension: skill imported after the connection is already open", () => {
  let work = ""
  let registryPath = ""
  let root = ""
  let port = 0
  let stop: () => Promise<void> = async () => {}
  const url = () => `http://127.0.0.1:${port}/mcp`
  const paths = () => ({ registryPath, root })

  async function rpc(method: string, params: Json = {}, headers: Record<string, string> = {}): Promise<{ status: number; json: Json }> {
    const res = await fetch(url(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
        "mcp-method": method,
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
    })
    return { status: res.status, json: JSON.parse(await res.text()) as Json }
  }
  const read = (uri: string) => rpc("resources/read", { uri }, { "mcp-name": uri })

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), "mcp-skills-late-"))
    registryPath = join(work, "imported-skills.json")
    root = join(work, "skills")
    port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "skills-late-test", version: "1.0.0" })).server,
      mcpModern: {
        enabled: true,
        extensions: {},
        decorateServer: async server => {
          await registerServedSkills(server, paths())
        },
      },
      conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
      events: createRuntimeEvents(),
      heartbeat: { start() {}, stop() {}, async fireNow() {} },
      meta: { workspace: process.cwd(), registered: [] },
    })
    stop = () => http.stop()
  })

  afterAll(async () => {
    await stop()
    await rm(work, { recursive: true, force: true })
  })

  it("serves the full SKILL.md text/markdown and still refuses hidden and unknown skills", async () => {
    // The connection discovers before any skill exists.
    const discovered = await rpc("server/discover")
    expect(discovered.status).toBe(200)
    expect(discovered.json.result.capabilities.extensions?.[EXT]).toEqual({})
    expect(discovered.json.result.capabilities.resources).toBeUndefined()

    // Import after that: no reconnect happens on the modern era, each request builds its own server.
    const src = join(work, "src-agentproto")
    const skillMd = "---\nname: agentproto\ndescription: Skill de test campagne (OC-04)\n---\n# AgentProto skill de test\n\nContenu lisible par skill://agentproto/SKILL.md.\n"
    expect(Buffer.byteLength(skillMd, "utf8")).toBe(146)
    await mkdir(src, { recursive: true })
    await writeFile(join(src, "SKILL.md"), skillMd)
    await importSkill({ sourcePath: src }, paths())

    const got = await read("skill://agentproto/SKILL.md")
    expect(got.status).toBe(200)
    expect(got.json.result.contents).toEqual([{ uri: "skill://agentproto/SKILL.md", mimeType: "text/markdown", text: skillMd }])
    expect(Buffer.byteLength(got.json.result.contents[0].text, "utf8")).toBe(146)

    // A hidden skill (write class, anonymous caller) and an unknown skill are absent, not leaked.
    const hiddenSrc = join(work, "src-hidden")
    await writeSkill(hiddenSrc, "hidden")
    await importSkill({ sourcePath: hiddenSrc, access: "write" }, paths())
    const hidden = await read("skill://hidden/SKILL.md")
    const unknown = await read("skill://inexistant-xyz/SKILL.md")
    expect(hidden.status).toBe(400)
    expect(unknown.status).toBe(400)
    expect(hidden.json.error.code).toBe(-32602)
    expect(unknown.json.error.code).toBe(-32602)
    expect(hidden.json.error.message.replace("hidden", "X")).toBe(unknown.json.error.message.replace("inexistant-xyz", "X"))
  })

  it("re-imports the updated source bytes for the same id (the durable copy is a snapshot until then)", async () => {
    const src = join(work, "src-agentproto")
    const updated = "---\nname: agentproto\ndescription: Skill de test campagne (OC-05)\n---\n# Updated\n\nUpdated paragraph.\n"
    await writeFile(join(src, "SKILL.md"), updated)
    // Editing the source alone does not change the served copy.
    const before = await read("skill://agentproto/SKILL.md")
    expect(before.json.result.contents[0].text).not.toBe(updated)
    // Calling skill_import again replaces the snapshot and is served immediately.
    await importSkill({ sourcePath: src }, paths())
    const after = await read("skill://agentproto/SKILL.md")
    expect(after.status).toBe(200)
    expect(after.json.result.contents).toEqual([{ uri: "skill://agentproto/SKILL.md", mimeType: "text/markdown", text: updated }])
  })
})
