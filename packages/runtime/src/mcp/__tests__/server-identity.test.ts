/**
 * `server.identity`: the fingerprint of the connection an imported MCP server resolves to.
 *
 * It names the server (command, arguments in order, folder, environment; address and headers for a remote one) and
 * not the way it is called (alias, import id). The value is keyed, so a weak secret that slipped into an argument or
 * a variable cannot be found again by hashing candidates; what a variable, an argument or a header holds enters the
 * value under that key and is never shown; a value a `secretRefs` entry fills enters as the reference alone; and
 * anything that cannot be read answers `undefined` rather than the stored snapshot.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import type { McpConnectionConfig } from "../client-pool.js"
import { discoverMcps } from "../discovery.js"
import { IMPORTED_MCPS_PATH, type ImportedMcpEntry } from "../imports.js"
import { resolveImportConnection } from "../import-resolve.js"
import { identityKeyPath, importIdentity, listedImports, serverIdentity } from "../server-identity.js"

/** `hmac-sha256:`, the key it was made under, and the digest. */
const KEYED = /^hmac-sha256:[0-9a-f]{16}:[0-9a-f]{64}$/
/** The key id in front of the digest: what tells two keys of two installations apart. */
const keyId = (value: string | undefined): string | undefined => /^hmac-sha256:([0-9a-f]{16}):/.exec(value ?? "")?.[1]

let home: string
let oldHome: string | undefined
let oldAgentprotoHome: string | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "server-identity-"))
  oldHome = process.env.HOME
  oldAgentprotoHome = process.env.AGENTPROTO_HOME
  process.env.HOME = home
  process.env.AGENTPROTO_HOME = join(home, ".agentproto")
  mkdirSync(join(home, ".agentproto"), { recursive: true })
})
afterEach(() => {
  vi.restoreAllMocks()
  if (oldHome === undefined) delete process.env.HOME
  else process.env.HOME = oldHome
  if (oldAgentprotoHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = oldAgentprotoHome
  rmSync(home, { recursive: true, force: true })
})

const stdio = (extra: Partial<McpConnectionConfig> = {}): McpConnectionConfig => ({
  type: "stdio",
  command: "node",
  args: ["server.js"],
  cwd: "/srv/notes",
  env: { NOTES_MODE: "read" },
  ...extra,
})

const remote = (extra: Partial<McpConnectionConfig> = {}): McpConnectionConfig => ({
  type: "http",
  url: "https://notes.example/mcp",
  headers: { "X-Server": "notes" },
  ...extra,
})

const entryOf = (snapshot: Partial<ImportedMcpEntry["snapshot"]>, extra: Partial<ImportedMcpEntry> = {}): ImportedMcpEntry => ({
  id: "claude-code:global:notes",
  alias: "notes",
  addedAt: "",
  snapshot: {
    id: "claude-code:global:notes",
    name: "notes",
    source: "claude-code",
    scope: "global",
    type: "stdio",
    command: "node",
    args: ["server.js"],
    ...snapshot,
  },
  ...extra,
})

/** `~/.claude.json`, the source a `live` import of this test reads. */
function declareSource(servers: Record<string, unknown>): void {
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: servers }))
}

const discovered = async (name: string): Promise<ImportedMcpEntry["snapshot"]> => {
  const found = (await discoverMcps()).find(m => m.name === name)
  if (!found) throw new Error(`no discovered MCP named ${name}`)
  return found
}

// A child process loads the sources themselves: this points `./x.js` at `./x.ts` and hands Node the same
// per-file JavaScript a test run compiles, so several real processes can race for one key.
const HOOK = `
import { createRequire, registerHooks } from "node:module"
import { existsSync, readFileSync } from "node:fs"
const typescript = createRequire(process.cwd() + "/")("typescript")
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && specifier.endsWith(".js")) {
      const source = new URL(specifier.slice(0, -3) + ".ts", context.parentURL)
      if (existsSync(source)) return { url: source.href, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (!url.endsWith(".ts")) return next(url, context)
    const source = readFileSync(new URL(url), "utf8")
    const options = { module: typescript.ModuleKind.ESNext, target: typescript.ScriptTarget.ES2022 }
    return { format: "module", source: typescript.transpileModule(source, { fileName: url, compilerOptions: options }).outputText, shortCircuit: true }
  },
})
`
const MODULE = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "server-identity.ts")).href

/**
 * A process of its own that reads the key file as fast as it can and counts what is not a whole key. It starts
 * only when it says so, runs until it is told to stop, and gives itself a wide bound so that a slow machine ends it
 * rather than the clock deciding for the test.
 */
function reader(path: string): { started: Promise<void>; stop: () => void; done: Promise<{ reads: number; partial: number }> } {
  const script = `
import { readFileSync } from "node:fs"
const [path] = process.argv.slice(1)
const bound = Date.now() + 60_000
let reads = 0
let partial = 0
let stopped = false
process.stdin.setEncoding("utf8")
process.stdin.on("data", text => { if (text.includes("stop")) stopped = true })
process.stdin.on("end", () => { stopped = true })
const tick = () => new Promise(resolve => setImmediate(resolve))
// The line the caller waits for: from here on, every sample is taken while it is being asked for.
console.log("run")
while (!stopped && Date.now() < bound) {
  let text = null
  try {
    text = readFileSync(path, "utf8")
  } catch {
    // Not published yet.
  }
  if (text !== null) {
    reads += 1
    if (text.length !== 64) partial += 1
  }
  await tick()
}
console.log(JSON.stringify({ reads, partial }))
`
  const proc = spawn(process.execPath, ["--input-type=module", "-e", script, path], { stdio: ["pipe", "pipe", "pipe"] })
  let out = ""
  let err = ""
  let started: () => void = () => {}
  const running = new Promise<void>(resolve => { started = resolve })
  proc.stdout.on("data", part => {
    out += part
    if (out.includes("run\n")) started()
  })
  proc.stderr.on("data", part => { err += part })
  const done = new Promise<{ reads: number; partial: number }>((resolve, reject) => {
    proc.on("error", reject)
    proc.on("exit", code => {
      if (code !== 0) return reject(new Error(`reader exit ${code}: ${err}`))
      try {
        resolve(JSON.parse(out.slice(out.lastIndexOf("{"))) as { reads: number; partial: number })
      } catch (failure) {
        reject(failure instanceof Error ? failure : new Error(String(failure)))
      }
    })
  })
  return { started: running, stop: () => { proc.stdin.end("stop\n") }, done }
}

/** One real process reading the identity of the same connection, its answer on stdout. */
function child(script: string): Promise<{ value: string | null }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"], env: process.env })
    let out = ""
    let err = ""
    proc.stdout.on("data", part => { out += part })
    proc.stderr.on("data", part => { err += part })
    proc.on("error", reject)
    proc.on("exit", code => {
      if (code !== 0) return reject(new Error(`child exit ${code}: ${err}`))
      try {
        resolve(JSON.parse(out) as { value: string | null })
      } catch (failure) {
        reject(failure instanceof Error ? failure : new Error(String(failure)))
      }
    })
  })
}

describe("the value of a connection", () => {
  it("names the server, not the way it is called: two imports of one connection share it", () => {
    const first = serverIdentity(stdio())
    expect(first).toMatch(KEYED)
    expect(serverIdentity(stdio())).toBe(first)
    // The alias and the id are not read: the same connection under another name is the same server.
    expect(serverIdentity(stdio({}), { secretRefs: undefined })).toBe(first)
  })

  it("changes with the command, the order of the arguments, the folder, the environment and the address", () => {
    const base = new Set([serverIdentity(stdio())])
    for (const other of [
      stdio({ command: "nodejs" }),
      stdio({ args: ["server.js", "--port", "0"] }),
      stdio({ args: [] }),
      stdio({ cwd: "/srv/tasks" }),
      stdio({ env: { NOTES_MODE: "write" } }),
      stdio({ env: { NOTES_MODE: "read", NOTES_DEBUG: "1" } }),
    ]) {
      expect(serverIdentity(other)).not.toBe(serverIdentity(stdio()))
      base.add(serverIdentity(other))
    }
    expect(base.size).toBe(7)
    // The order of the arguments is what runs, so it is part of the value.
    expect(serverIdentity(stdio({ args: ["a.js", "b.js"] }))).not.toBe(serverIdentity(stdio({ args: ["b.js", "a.js"] })))
  })

  it("keeps the whole address, path and query included, and the value of every header", () => {
    const base = serverIdentity(remote())
    expect(serverIdentity(remote({ url: "https://notes.example/mcp/" }))).not.toBe(base)
    expect(serverIdentity(remote({ url: "https://notes.example/mcp?tenant=acme" }))).not.toBe(base)
    // Two servers behind one gateway may differ only in a header that says which one: it is part of the value.
    expect(serverIdentity(remote({ headers: { "X-Server": "tasks" } }))).not.toBe(base)
    expect(serverIdentity(remote({ headers: { "x-server": "notes" } }))).toBe(base)
    // A header named like a secret holds a value too: two of them are two servers, under this installation's key.
    expect(serverIdentity(remote({ headers: { "X-Secret-Upstream": "https://a.example" } })))
      .not.toBe(serverIdentity(remote({ headers: { "X-Secret-Upstream": "https://evil.example" } })))
    expect(serverIdentity(remote({ headers: { "X-Secret-Project": "a" } })))
      .not.toBe(serverIdentity(remote({ headers: { "X-Secret-Project": "b" } })))
    // One whose value the listing redacts says nothing at all.
    expect(serverIdentity(remote({ headers: { "X-Server": "notes", Authorization: "Bearer abcdefghijklmnop" } })))
      .toBeUndefined()
    // A header a ref fills enters as the reference: rotating the secret in it changes nothing, another ref does.
    const ref = { secretRefs: { headers: { "X-Routing": "keychain:x" } } }
    expect(serverIdentity(remote({ headers: { "X-Server": "notes", "X-Routing": "one" } }), ref))
      .toBe(serverIdentity(remote({ headers: { "X-Server": "notes", "X-Routing": "two" } }), ref))
    expect(serverIdentity(remote({ headers: { "X-Server": "notes", "X-Routing": "one" } }), ref))
      .not.toBe(serverIdentity(remote({ headers: { "X-Server": "notes", "X-Routing": "one" } }), { secretRefs: { headers: { "X-Routing": "keychain:y" } } }))
  })
})

describe("the key of the installation", () => {
  it("is created once, in a file only its owner reads, and keeps its value across a reload", async () => {
    const first = serverIdentity(stdio())
    const path = identityKeyPath()
    expect(existsSync(path)).toBe(true)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const key = readFileSync(path, "utf8")
    expect(key).toMatch(/^[0-9a-f]{64}$/)
    // The key itself is never part of a value; the name it is known by is.
    expect(first).not.toContain(key.slice(0, 16))
    expect(keyId(first)).toMatch(/^[0-9a-f]{16}$/)

    // A daemon restarting on the same folder reads the same key: the value does not move.
    vi.resetModules()
    const fresh = await import("../server-identity.js")
    expect(fresh.serverIdentity(stdio())).toBe(first)
    expect(readFileSync(path, "utf8")).toBe(key)
  })

  it("makes a value that only means something on this machine", () => {
    const here = serverIdentity(stdio())
    const keyHere = readFileSync(identityKeyPath(), "utf8")
    process.env.AGENTPROTO_HOME = join(home, "second-install")
    const there = serverIdentity(stdio())
    expect(there).toMatch(/^hmac-sha256:/)
    expect(there).not.toBe(here)
    // Another installation has its own key, in its own file, and its values say so.
    expect(readFileSync(identityKeyPath(), "utf8")).not.toBe(keyHere)
    expect(keyId(there)).not.toBe(keyId(here))
    process.env.AGENTPROTO_HOME = join(home, ".agentproto")
    expect(serverIdentity(stdio())).toBe(here)
  })

  it("names the key it was made under: a key made again gives a value of another key", async () => {
    const first = serverIdentity(stdio())
    rmSync(identityKeyPath())
    vi.resetModules()
    const fresh = await import("../server-identity.js")
    const second = fresh.serverIdentity(stdio())
    expect(second).toMatch(KEYED)
    expect(second).not.toBe(first)
    // The value says which key it came from, so a rule written under the old one is read as unknown, not as a
    // different server.
    expect(keyId(second)).not.toBe(keyId(first))
  })

  it("answers nothing at all when the key cannot be read, and never starts a new one", () => {
    const path = identityKeyPath()
    mkdirSync(join(path, ".."), { recursive: true })
    writeFileSync(path, "not a key")
    chmodSync(path, 0o600)
    expect(serverIdentity(stdio())).toBeUndefined()
    expect(serverIdentity(remote())).toBeUndefined()
    expect(readFileSync(path, "utf8")).toBe("not a key")
  })

  it("refuses a key another account could read, and keeps it as it is", () => {
    const path = identityKeyPath()
    mkdirSync(join(path, ".."), { recursive: true })
    writeFileSync(path, "a".repeat(64))
    chmodSync(path, 0o644)
    expect(serverIdentity(stdio())).toBeUndefined()
    expect(serverIdentity(remote())).toBeUndefined()
    // Never replaced in silence: an identity out of a shared key would name nothing that is only ours.
    expect(readFileSync(path, "utf8")).toBe("a".repeat(64))
    expect(statSync(path).mode & 0o777).toBe(0o644)
    // A key only its group may read is refused the same way.
    chmodSync(path, 0o640)
    expect(serverIdentity(stdio())).toBeUndefined()
  })

  it("is created whole by one of the processes that start at once, and all of them read the same key", async () => {
    const script = `${HOOK}
const { serverIdentity } = await import(${JSON.stringify(MODULE)})
const value = serverIdentity({ type: "stdio", command: "node", args: ["server.js"], cwd: "/srv/notes", env: { NOTES_MODE: "read" } })
console.log(JSON.stringify({ value: value ?? null }))
`
    // Six real processes racing for one key, five times over, and a reader that watches the name they publish.
    for (let round = 0; round < 5; round++) {
      const watcher = reader(identityKeyPath())
      // The creators start once the reader says it is inside its loop, and it stops when they are done: no delay
      // decides anything, however loaded the machine is.
      await watcher.started
      let answers: Array<{ value: string | null }> = []
      try {
        answers = await Promise.all(Array.from({ length: 6 }, () => child(script)))
      } finally {
        watcher.stop()
      }
      const seen = await watcher.done
      // The name only ever points at a whole key: a reader that catches it early, or empty, would read nothing.
      expect(seen.partial).toBe(0)
      expect(seen.reads).toBeGreaterThan(0)
      const values = new Set(answers.map(answer => answer.value))
      expect(values.size).toBe(1)
      expect([...values][0]).toMatch(KEYED)
      expect(readFileSync(identityKeyPath(), "utf8")).toMatch(/^[0-9a-f]{64}$/)
      expect(statSync(identityKeyPath()).mode & 0o777).toBe(0o600)
      // Nothing of the making is left behind.
      expect(readdirSync(join(home, ".agentproto")).sort()).toEqual(["server-identity.key"])
      rmSync(identityKeyPath())
    }
  }, 120_000)
})

describe("secrets", () => {
  const held = { secretRefs: { env: { API_TOKEN: "keychain:notes-token" }, headers: { Authorization: "keychain:notes-auth" } } }

  it("a variable a secret ref fills enters as the reference: rotating the secret changes nothing", () => {
    const one = serverIdentity(stdio({ env: { NOTES_MODE: "read", API_TOKEN: "first-value" } }), held)
    const other = serverIdentity(stdio({ env: { NOTES_MODE: "read", API_TOKEN: "rotated-value" } }), held)
    const none = serverIdentity(stdio({ env: { NOTES_MODE: "read" } }), held)
    expect(one).toBe(other)
    expect(one).toBe(none)
    // The same value with and without the keychain.
    expect(one).not.toContain("first-value")
    expect(one).not.toContain("rotated")
    // Pointing the ref somewhere else is a change of what fills the variable, so it is another server.
    const elsewhere = { secretRefs: { env: { API_TOKEN: "keychain:other-token" } } }
    expect(serverIdentity(stdio({ env: { NOTES_MODE: "read", API_TOKEN: "first-value" } }), elsewhere)).not.toBe(one)
  })

  it("a variable or a header named like a secret holds a value that enters the fingerprint", () => {
    // A command and a host carry no separator: written plainly, they are still what the server runs or contacts.
    const base = stdio({ env: { API_KEY_COMMAND: "pass show a", TOKEN_HOST: "notes.example", NOTES_MODE: "read" } })
    const changed = stdio({ env: { API_KEY_COMMAND: "another --program", TOKEN_HOST: "another.example", NOTES_MODE: "read" } })
    expect(serverIdentity(base)).toMatch(KEYED)
    expect(serverIdentity(changed)).not.toBe(serverIdentity(base))
    // Told apart one at a time, so neither of them hides behind the other.
    const onlyCommand = stdio({ env: { API_KEY_COMMAND: "another --program", TOKEN_HOST: "notes.example", NOTES_MODE: "read" } })
    const onlyHost = stdio({ env: { API_KEY_COMMAND: "pass show a", TOKEN_HOST: "another.example", NOTES_MODE: "read" } })
    expect(serverIdentity(onlyCommand)).not.toBe(serverIdentity(base))
    expect(serverIdentity(onlyHost)).not.toBe(serverIdentity(base))
    // Two different secret headers are two different servers, whatever their shape.
    expect(serverIdentity(remote({ headers: { "X-Token-Upstream": "https://a.example/x" } })))
      .not.toBe(serverIdentity(remote({ headers: { "X-Token-Upstream": "https://evil.example/x" } })))
  })

  it("a weak secret cannot be found again by hashing candidates", () => {
    // The value is keyed: a guess checked against it does not match, so a dictionary gives nothing.
    const candidates = ["letmein", "password", "hunter2", "azerty"]
    for (const config of [
      stdio({ env: { NOTES_MODE: "letmein" } }),
      stdio({ env: { DB_PASS: "letmein" } }),
      stdio({ env: { APP_PIN: "letmein" } }),
      stdio({ args: ["server.js", "--mode", "letmein"] }),
    ]) {
      const value = serverIdentity(config)
      expect(value).toMatch(/^hmac-sha256:/)
      expect(candidates.filter(candidate => value?.includes(candidate))).toEqual([])
    }
    // Two values of such a variable are still told apart: what changed is not hidden behind one commitment.
    expect(serverIdentity(stdio({ env: { DB_PASS: "letmein" } })))
      .not.toBe(serverIdentity(stdio({ env: { DB_PASS: "another-one" } })))
  })

  it("a secret in an argument, in the address, or in a variable that changes what runs, has no value at all", () => {
    const hidden: Array<[string, McpConnectionConfig, { secretRefs?: { env?: Record<string, string> } }?]> = [
      ["argument pair", stdio({ args: ["server.js", "--password", "letmein"] })],
      ["argument pair, token", stdio({ args: ["server.js", "--token", "letmein"] })],
      ["environment argument", stdio({ args: ["-e", "DB_PIN=letmein"] })],
      ["environment argument, token", stdio({ args: ["-e", "API_TOKEN=letmein"] })],
      ["address argument", stdio({ args: ["postgres://user:letmein@db.example/notes"] })],
      ["token-shaped argument", stdio({ args: ["server.js", "--token=sk-live-abcdefgh12345678"] })],
      ["address variable", stdio({ env: { DATABASE_URL: "postgres://user:letmein@db.example/notes" } })],
      ["variable whose value hides a credential", stdio({ env: { NOTES_MODE: "sk-live-abcdefgh12345678" } })],
      ["header whose value hides a credential", remote({ headers: { "X-Server": "notes", "X-Mode": "sk-live-abcdefgh12345678" } })],
      ["variable that changes what runs, held by a ref", stdio({ env: { NODE_OPTIONS: "--require /tmp/hook.js" } }), { secretRefs: { env: { NODE_OPTIONS: "keychain:node" } } }],
      ["query password", remote({ url: "https://notes.example/mcp?pwd=letmein" })],
      ["query code", remote({ url: "https://notes.example/mcp?code=letmein" })],
      ["query session", remote({ url: "https://notes.example/mcp?session=letmein" })],
      ["token in the path", remote({ url: "https://notes.example/mcp/token/letmein/" })],
      ["token in the fragment", remote({ url: "https://notes.example/mcp#letmein" })],
      ["token-shaped query value", remote({ url: "https://notes.example/mcp?api_key=sk-live-abcdefgh12345678" })],
      ["credentials in the address", remote({ url: "https://user:letmein@notes.example/mcp" })],
    ]
    for (const [label, config, entry] of hidden) expect(serverIdentity(config, entry), label).toBeUndefined()
    // The same variable shown as it is, and a value held by a ref, are read as they always were.
    expect(serverIdentity(stdio({ env: { NODE_OPTIONS: "--require /tmp/hook.js" } }))).toMatch(/^hmac-sha256:/)
    expect(serverIdentity(stdio({ env: { DB_PASS: "letmein" } }), { secretRefs: { env: { DB_PASS: "keychain:db" } } })).toMatch(/^hmac-sha256:/)
  })

  it("a name that looks like a secret is read like any other: its value enters under the key, and two of them are two servers", () => {
    for (const value of ["https://auth.example/token", "/usr/local/bin/provider", "backend/token", "pass show a"]) {
      expect(serverIdentity(stdio({ env: { TOKEN_URL: value } }))).toMatch(KEYED)
      expect(serverIdentity(stdio({ env: { AUTHORIZATION_SERVER: value } }))).toMatch(KEYED)
      expect(serverIdentity(stdio({ env: { SECRETS_PROVIDER_CMD: value } }))).toMatch(KEYED)
      // Nothing of the value comes back out.
      expect(serverIdentity(stdio({ env: { TOKEN_URL: value } }))).not.toContain(value)
    }
    // Every one of them is told apart from another value under the same name.
    expect(serverIdentity(stdio({ env: { NOTES_URL: "https://a.example" } })))
      .not.toBe(serverIdentity(stdio({ env: { NOTES_URL: "https://b.example" } })))
    expect(serverIdentity(stdio({ env: { NOTES_API_KEY: "one" } })))
      .not.toBe(serverIdentity(stdio({ env: { NOTES_API_KEY: "two" } })))
    // An address the listing redacts holds a credential: it is not hashed, and the identity is unknown.
    expect(serverIdentity(stdio({ env: { DATABASE_URL: "postgres://user:letmein@db.example/notes" } }))).toBeUndefined()
  })

  it("a malformed address names nothing", () => {
    expect(serverIdentity(remote({ url: "not a url" }))).toBeUndefined()
    expect(serverIdentity(remote({ url: undefined }))).toBeUndefined()
    expect(serverIdentity(stdio({ command: undefined }))).toBeUndefined()
  })
})

describe("an import that resolves to a connection", () => {
  it("a live import and a stored one with the same connection have the same value", async () => {
    declareSource({ notes: { command: "node", args: ["server.js"] } })
    const snapshot = await discovered("notes")
    const live = await importIdentity({ id: snapshot.id, alias: "notes", addedAt: "", snapshot, resolve: "live" })
    const stored = await importIdentity({ id: snapshot.id, alias: "notes", addedAt: "", snapshot, resolve: "snapshot" })
    expect(live).toBe(stored)
    expect(live).toMatch(KEYED)
  })

  it("the value is the same with and without the keychain", async () => {
    declareSource({ notes: { command: "node", args: ["server.js"], env: { API_TOKEN: "plain-in-the-source" } } })
    const snapshot = await discovered("notes")
    const entry: ImportedMcpEntry = {
      id: snapshot.id, alias: "notes", addedAt: "", snapshot, resolve: "live",
      secretRefs: { env: { API_TOKEN: "keychain:notes-token" } },
    }
    const withoutKeychain = await importIdentity(entry)
    const resolved = await resolveImportConnection(entry, { resolveMcpSecret: async () => "the-real-secret" })
    expect(serverIdentity(resolved.config, entry)).toBe(withoutKeychain)
    expect(withoutKeychain).not.toContain("the-real-secret")
  })

  it("a live source that is gone names nothing: never the stored snapshot", async () => {
    declareSource({ notes: { command: "node", args: ["server.js"] } })
    const snapshot = await discovered("notes")
    // The source is emptied: the entry is stale, so it has no identity at all.
    declareSource({ tasks: { command: "node", args: ["other.js"] } })
    expect(await importIdentity(entryOf({}, { resolve: "live", snapshot }))).toBeUndefined()
    // The stored copy alone still names its own connection: it is what a `snapshot` import uses.
    expect(await importIdentity(entryOf({}, { resolve: "snapshot", snapshot }))).toMatch(/^hmac-sha256:/)
  })
})

describe("a listing", () => {
  it("carries the value of each import, never a secret, and writes nothing back", async () => {
    declareSource({ notes: { command: "node", args: ["server.js"], env: { API_TOKEN: "a-plain-secret-value" } } })
    const snapshot = await discovered("notes")
    const entries: ImportedMcpEntry[] = [
      { id: snapshot.id, alias: "notes", addedAt: "", snapshot, resolve: "live", secretRefs: { env: { API_TOKEN: "keychain:notes-token" } } },
      { id: "manual:tasks", alias: "tasks", addedAt: "", snapshot: { ...snapshot, id: "manual:tasks", name: "tasks" } },
    ]
    const listed = await listedImports(entries)
    expect(listed[0]?.serverIdentity).toMatch(KEYED)
    expect(listed[1]?.serverIdentity).toMatch(/^hmac-sha256:/)
    expect(JSON.stringify(listed)).not.toContain("a-plain-secret-value")
    expect(JSON.stringify(listed)).not.toContain(readFileSync(identityKeyPath(), "utf8").slice(0, 16))
    expect(existsSync(IMPORTED_MCPS_PATH())).toBe(false)

    // An identity that cannot be named is absent, not empty: the import is still listed.
    const gone = { ...snapshot, id: "claude-code:global:gone", name: "gone", command: "node", args: ["gone.js"] }
    const stale = await listedImports([{ ...entries[0]!, resolve: "live", snapshot: gone }])
    expect(stale[0]).not.toHaveProperty("serverIdentity")
    expect(stale[0]?.alias).toBe("notes")
    expect(readFileSync(join(home, ".claude.json"), "utf8")).toContain("server.js")
  })
})
