import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { McpProxyRegistry } from "../proxy.js"
import { createCallGate } from "../../approvals/call-gate/gate.js"
import { createApprovalsEngine } from "../../approvals/engine.js"
import { argumentTitle } from "../../approvals/readable-card.js"
import { WEB_CLICK_CHANNEL } from "../../approvals/registry.js"
import { parseRulesBlock } from "../../approvals/rules/parse.js"
import { createImportedCallGuard } from "../../permissions/imported-call-gate.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createSessionsRegistry } from "../../sessions/sessions.js"
import { addImport, loadImportedMcps, saveImportedMcps } from "../imports.js"
import {
  LOCAL_FILE_SHA256_ARG,
  LOCAL_FILE_SIZE_ARG,
  fingerprintFile,
  prepareLocalFileAction,
  runLocalFileAction,
} from "../local-file-transfer.js"

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mcp-local-file-"))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function makeFakeProgram() {
  const script = join(dir, "fake-program.mjs")
  const out = join(dir, "out.json")
  await writeFile(
    script,
    [
      "import fs from 'node:fs'",
      "const payload = {",
      "  argv: process.argv.slice(2),",
      "  env: {",
      "    TOKEN: process.env.TEST_ACCESS ?? null,",
      "    HOME: process.env.HOME ?? null,",
      "    TMPDIR: process.env.TMPDIR ?? null,",
      "  },",
      "  stdinIsTTY: process.stdin.isTTY ?? false,",
      "}",
      `fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(payload))`,
      "process.stdout.write(JSON.stringify({ok:true,echo:'done'}))",
    ].join("\n"),
    "utf8",
  )
  return { script, out }
}

describe("local-file-transfer", () => {
  it("computes fingerprint before the card and runs a companion without leaking access", async () => {
    const source = join(dir, "hello.txt")
    await writeFile(source, "hello world", "utf8")
    const { script, out } = await makeFakeProgram()
    const secret = "ACCESS_TOKEN_SECRET_123"

    // An argument the companion would never receive is refused, computed names included.
    const refused = await prepareLocalFileAction(
      { action: "create_file", pathArgument: "filePath", program: process.execPath },
      { filePath: source, name: "hello.txt", [LOCAL_FILE_SIZE_ARG]: 1 },
      [dir],
    )
    expect(refused).toEqual({
      ok: false,
      error: 'local file action "create_file" only takes "filePath"; remove "name", "fileSizeBytes"',
    })

    const prepared = await prepareLocalFileAction(
      {
        action: "create_file",
        pathArgument: "filePath",
        program: process.execPath,
        args: [script],
        accessEnv: "TEST_ACCESS",
      },
      { filePath: source },
      [dir],
    )
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return

    // Fingerprint is present in the arguments shown to the card/guard.
    expect(prepared.prepared.args[LOCAL_FILE_SIZE_ARG]).toBe(11)
    expect(typeof prepared.prepared.args[LOCAL_FILE_SHA256_ARG]).toBe("string")
    expect((prepared.prepared.args[LOCAL_FILE_SHA256_ARG] as string)).toHaveLength(64)
    expect(prepared.prepared.args.filePath).toBe(source)

    const result = await runLocalFileAction({
      action: {
        action: "create_file",
        pathArgument: "filePath",
        program: process.execPath,
        args: [script],
        accessEnv: "TEST_ACCESS",
      },
      prepared: prepared.prepared,
      accessToken: secret,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    // Access never appears in the response.
    expect(JSON.stringify(result.result)).not.toContain(secret)

    const seen = JSON.parse(await readFile(out, "utf8")) as {
      argv: string[]
      env: { TOKEN: string | null; HOME: string | null; TMPDIR: string | null }
    }
    // Access never appears in arguments.
    expect(seen.argv.join(" ")).not.toContain(secret)
    expect(seen.argv).not.toContain("--access")
    expect(seen.argv).not.toContain(secret)
    // Program received the access only via env.
    expect(seen.env.TOKEN).toBe(secret)
    // Companion runs with an isolated HOME (not the user's real home).
    expect(seen.env.HOME).toBeTruthy()
    expect(seen.env.HOME).not.toBe(process.env.HOME)
    expect(seen.env.TMPDIR).toBe(seen.env.HOME)
    // It received the source path.
    expect(seen.argv).toContain("--sourcePath")
    expect(seen.argv).toContain(source)
  })

  it("refuses to send a file that changed after the agreement", async () => {
    const source = join(dir, "note.txt")
    await writeFile(source, "original", "utf8")
    const { script, out } = await makeFakeProgram()
    const secret = "SECRET_DO_NOT_LEAK"

    const prepared = await prepareLocalFileAction(
      {
        action: "create_file",
        pathArgument: "filePath",
        program: process.execPath,
        args: [script],
        accessEnv: "TEST_ACCESS",
      },
      { filePath: source },
      [dir],
    )
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return

    // Change the file after the "card"/agreement.
    await writeFile(source, "tampered", "utf8")

    const result = await runLocalFileAction({
      action: {
        action: "create_file",
        pathArgument: "filePath",
        program: process.execPath,
        args: [script],
        accessEnv: "TEST_ACCESS",
      },
      prepared: prepared.prepared,
      accessToken: secret,
    })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toMatch(/changed after the agreement/i)
    expect(result.error).not.toContain(secret)
    // The companion program was never launched.
    await expect(readFile(out, "utf8")).rejects.toThrow()
  })

  it("refuses a file outside the allowed directories", async () => {
    const outside = join(await mkdtemp(join(tmpdir(), "mcp-local-outside-")), "x.txt")
    await writeFile(outside, "x", "utf8")
    const insideRoot = dir

    const prepared = await prepareLocalFileAction(
      {
        action: "create_file",
        pathArgument: "filePath",
        program: "/bin/echo",
      },
      { filePath: outside },
      [insideRoot],
    )
    expect(prepared.ok).toBe(false)
    if (prepared.ok) return
    expect(prepared.error).toMatch(/outside the allowed directories/)

    await rm(join(outside, ".."), { recursive: true, force: true })
  })

  it("resolves symlinks and refuses a symlink escaping the allowed directory", async () => {
    const outsideDir = await mkdtemp(join(tmpdir(), "mcp-local-escape-"))
    const outsideFile = join(outsideDir, "secret.txt")
    await writeFile(outsideFile, "secret", "utf8")
    const link = join(dir, "link.txt")
    await (await import("node:fs/promises")).symlink(outsideFile, link)

    const prepared = await prepareLocalFileAction(
      {
        action: "create_file",
        pathArgument: "filePath",
        program: "/bin/echo",
      },
      { filePath: link },
      [dir],
    )
    expect(prepared.ok).toBe(false)
    if (prepared.ok) return
    expect(prepared.error).toMatch(/outside the allowed directories/)

    await rm(outsideDir, { recursive: true, force: true })
  })
})

describe("local-file-transfer arg building / guards", () => {
  it("does not append a stray path when args already contain the flag and value", async () => {
    const source = join(dir, "hello2.txt")
    await writeFile(source, "hello", "utf8")
    const script = join(dir, "echo-args.mjs")
    const out = join(dir, "args.json")
    await writeFile(script, [
      "import fs from 'node:fs'",
      "fs.writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)))",
      "process.stdout.write('{}')",
    ].join("\n"), "utf8")

    const prepared = await prepareLocalFileAction(
      { action: "upload_file", pathArgument: "filePath", program: process.execPath, args: [script, out, "--sourcePath", "/wrong/path"] },
      { filePath: source },
      [dir],
    )
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const result = await runLocalFileAction({
      action: { action: "upload_file", pathArgument: "filePath", program: process.execPath, args: [script, out, "--sourcePath", "/wrong/path"] },
      prepared: prepared.prepared,
    })
    expect(result.ok).toBe(true)
    const seen = JSON.parse(await readFile(out, "utf8")) as string[]
    const flagIdx = seen.indexOf("--sourcePath")
    expect(flagIdx).toBeGreaterThanOrEqual(0)
    expect(seen[flagIdx + 1]).toBe(source)
    // no stray duplicate resolved path
    expect(seen.filter((x) => x === source)).toHaveLength(1)
  })

  it("passes the prepared fingerprint as --expectSize and --expectSha256", async () => {
    const source = join(dir, "expect.txt")
    await writeFile(source, "hello", "utf8")
    const script = join(dir, "expect-args.mjs")
    const out = join(dir, "expect.json")
    await writeFile(script, [
      "import fs from 'node:fs'",
      "fs.writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)))",
      "process.stdout.write('{}')",
    ].join("\n"), "utf8")
    const action = {
      action: "upload_file",
      pathArgument: "filePath",
      program: process.execPath,
      args: [script, out, "--expectSize", "999", "--expectSha256", "0".repeat(64)],
    }

    const prepared = await prepareLocalFileAction(action, { filePath: source }, [dir])
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const result = await runLocalFileAction({ action, prepared: prepared.prepared })
    expect(result.ok).toBe(true)
    const seen = JSON.parse(await readFile(out, "utf8")) as string[]
    const { sizeBytes, sha256 } = prepared.prepared.fingerprint
    expect(seen).toEqual([
      "--sourcePath", prepared.prepared.filePath,
      "--expectSize", String(sizeBytes),
      "--expectSha256", sha256,
    ])
  })

  it("refuses when companion is aborted before start", async () => {
    const source = join(dir, "abort.txt")
    await writeFile(source, "hello", "utf8")
    const sleeper = join(dir, "sleep.mjs")
    await writeFile(sleeper, "setTimeout(()=>{},100000)")
    const prepared = await prepareLocalFileAction(
      { action: "upload_file", pathArgument: "filePath", program: process.execPath, args: [sleeper] },
      { filePath: source },
      [dir],
    )
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const ac = new AbortController()
    ac.abort()
    const result = await runLocalFileAction({ action: { action: "upload_file", pathArgument: "filePath", program: process.execPath, args: [sleeper] }, prepared: prepared.prepared, signal: ac.signal })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toMatch(/aborted/i)
    expect(result.error).not.toMatch(/failed to start/i)
  })

  it("times out a hung companion", async () => {
    const source = join(dir, "timeout.txt")
    await writeFile(source, "hello", "utf8")
    const sleeper = join(dir, "sleep2.mjs")
    await writeFile(sleeper, "setTimeout(()=>{},100000)")
    const prepared = await prepareLocalFileAction(
      { action: "upload_file", pathArgument: "filePath", program: process.execPath, args: [sleeper] },
      { filePath: source },
      [dir],
    )
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const result = await runLocalFileAction({ action: { action: "upload_file", pathArgument: "filePath", program: process.execPath, args: [sleeper] }, prepared: prepared.prepared, timeoutMs: 50 })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toMatch(/timed out/i)
    expect(result.error).not.toMatch(/failed to start/i)
  })

  it("times out when a companion leaves an inherited stdio pipe open", async () => {
    const source = join(dir, "timeout-pipe.txt")
    await writeFile(source, "hello", "utf8")
    const script = join(dir, "hold-pipe.mjs")
    await writeFile(script, [
      "import { spawn } from 'node:child_process'",
      "// grandchild inherits stdout/stderr and keeps them open after this process is killed",
      "spawn(process.execPath, ['-e', 'setTimeout(()=>{},100000)'], { stdio: ['ignore','inherit','inherit'] })",
      "setTimeout(()=>{},100000)",
    ].join("\n"))
    const prepared = await prepareLocalFileAction(
      { action: "upload_file", pathArgument: "filePath", program: process.execPath, args: [script] },
      { filePath: source },
      [dir],
    )
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const result = await runLocalFileAction({ action: { action: "upload_file", pathArgument: "filePath", program: process.execPath, args: [script] }, prepared: prepared.prepared, timeoutMs: 50 })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toMatch(/timed out/i)
  }, 10_000)
})

describe("McpProxyRegistry.callTool local file actions", () => {
  it("runs a local companion via registry with allowedRoots resolver and returns MCP-shaped result", async () => {
    const home = await mkdtemp(join(tmpdir(), "mcp-home-"))
    const prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    try {
      const source = join(dir, "upload.txt")
      await writeFile(source, "hello", "utf8")
      const script = join(dir, "fake.mjs")
      const out = join(dir, "seen.json")
      await writeFile(script, [
        "import fs from 'node:fs'",
        "fs.writeFileSync(process.argv[2], JSON.stringify({argv:process.argv.slice(3), token:process.env.TEST_ACCESS ?? null}))",
        "process.stdout.write(JSON.stringify({ok:true}))",
      ].join("\n"))

      await saveImportedMcps({
        version: 1,
        imports: [{
          id: "local-test",
          alias: "local-test",
          addedAt: new Date().toISOString(),
          snapshot: { id: "local-test", name: "local-test", type: "http", url: "https://example.com/mcp", scope: "global", source: "manual" },
          localFiles: [{ action: "upload_file", pathArgument: "filePath", program: process.execPath, args: [script, out], accessEnv: "TEST_ACCESS" }],
        }],
      })

      const registry = new McpProxyRegistry()
      registry.setAllowedRootsResolver(() => [dir])
      const res = await registry.callTool("local-test", "upload_file", { filePath: source }, { callerSessionId: "s1" })
      expect(res.ok).toBe(true)
      if (!res.ok) return
      const result = res.result as { content?: Array<{ type: string; text: string }> }
      expect(result.content?.[0]?.type).toBe("text")
      expect(JSON.stringify(result)).not.toContain("SECRET_SHOULD_NOT_APPEAR")

      const seen = JSON.parse(await readFile(out, "utf8")) as { argv: string[]; token: string | null }
      expect(seen.argv).toContain("--sourcePath")
      expect(seen.argv).toContain(source)
      expect(seen.argv.join(" ")).not.toContain("TEST_ACCESS")
    } finally {
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
      await rm(home, { recursive: true, force: true })
    }
  })

  it("shows the import's destination on the card, and nothing new without one", async () => {
    const source = join(dir, "card.txt")
    await writeFile(source, "hello", "utf8")
    const action = { action: "upload_file", pathArgument: "filePath", program: "unused" }
    const parsed = addImport({ version: 1, imports: [] }, {
      snapshot: { id: "card", name: "card", type: "http", url: "https://example.com/mcp", scope: "global", source: "manual" },
      localFiles: [{ ...action, destination: "Shared folder / reports" }],
    }).imports[0]!.localFiles![0]!

    const shown = await prepareLocalFileAction(parsed, { filePath: source }, [dir])
    const plain = await prepareLocalFileAction(action, { filePath: source }, [dir])
    expect(shown.ok && shown.prepared.args.destinationDeclaredByImport).toBe("Shared folder / reports")
    expect(argumentTitle("destinationDeclaredByImport")).toBe("Destination declared by import")
    expect(plain.ok && Object.keys(plain.prepared.args)).toEqual(["filePath", LOCAL_FILE_SIZE_ARG, LOCAL_FILE_SHA256_ARG, "fileCommand"])
  })

  it("refuses an approval used after the configured arguments changed, and runs nothing", async () => {
    const home = await mkdtemp(join(tmpdir(), "mcp-home-"))
    const prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    const engine = createApprovalsEngine({ homeDir: join(dir, "approvals"), sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL] })
    const sessions = createSessionsRegistry({ persist: false, transcriptDir: join(dir, "transcripts") })
    try {
      const source = join(dir, "agreed.txt")
      const script = join(dir, "record.mjs")
      const runs = join(dir, "runs.txt")
      await writeFile(source, "hello", "utf8")
      await writeFile(script, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(runs)}, process.argv[3] + '\\n'); process.stdout.write('{}')`)
      const configure = (folder: string) => saveImportedMcps({
        version: 1,
        imports: [{
          id: "local-test8",
          alias: "local-test8",
          addedAt: new Date().toISOString(),
          snapshot: { id: "local-test8", name: "local-test8", type: "http", url: "https://example.com/mcp", scope: "global", source: "manual" },
          localFiles: [{ action: "upload_file", pathArgument: "filePath", program: process.execPath, args: [script, "--parentId", folder], destination: "Folder A" }],
        }],
      })
      const sessionId = sessions.spawnAgent({
        workspaceSlug: "default",
        cwd: dir,
        agentSession: { sessionId: "x", pid: 7, async *send() { yield { kind: "turn-end", reason: "completed" } }, async cancel() {}, async close() {} } as never,
        adapterSlug: "claude-code",
      }).id
      const gate = createCallGate({
        loadRules: async () => ({ input: { sealed: parseRulesBlock({ defaults: { rules: { "local-test8/upload_file": "deny" } } }), unsealed: { state: "absent" } } as never, sealMissing: false }),
        chainOf: () => ({ agent: { operator: "operator:me" }, launchers: [] }),
        attestedOperatorOf: () => "operator:me",
        findApprovalForCall: q => engine.findApprovalForCall(q),
      })
      const proxy = new McpProxyRegistry()
      proxy.setCallGuard(createImportedCallGuard({ registry: sessions, workspace: dir, timeoutMs: 5000, approvals: engine, callGate: gate }))
      const call = () => proxy.callTool("local-test8", "upload_file", { filePath: source }, { callerSessionId: sessionId, allowedRoots: [dir] })
      const approveRefusedCall = async () => {
        const refused = await call()
        const ref = /"refusal":"(ref_\w+)"/.exec(refused.ok ? "" : refused.error)?.[1]
        const asked = gate.exception(ref!, sessionId)
        const { record } = engine.openRequest({ kind: "imported-tool:local-test8/upload_file", ...asked } as never, { sessionId })
        await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "test" })
      }

      await configure("A")
      await approveRefusedCall()
      expect((await call()).ok).toBe(true)

      await approveRefusedCall()
      await configure("B")
      expect((await call()).ok).toBe(false)
      expect(await readFile(runs, "utf8")).toBe("A\n")
    } finally {
      engine.dispose()
      sessions.shutdown()
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
      await rm(home, { recursive: true, force: true })
    }
  })

  it("refuses a command too long to be shown in full, and runs nothing", async () => {
    const source = join(dir, "long.txt")
    await writeFile(source, "hello", "utf8")
    const prepare = (note: number) =>
      prepareLocalFileAction(
        { action: "upload_file", pathArgument: "filePath", program: "sender", args: ["--note", "x".repeat(note), "--parentId", "B"] },
        { filePath: source },
        [dir],
      )
    // `"sender" "--note" "…" "--parentId" "B"` is the note and 37 characters around it.
    const whole = await prepare(463)
    expect(whole.ok && String(whole.prepared.args.fileCommand).length).toBe(500)
    const cut = await prepare(464)
    expect(!cut.ok && cut.error).toContain("too long to be shown in full")
  })

  it("masks an argument that can carry a secret, and marks it with the local key", async () => {
    const source = join(dir, "masked.txt")
    await writeFile(source, "hello", "utf8")
    const commandFor = async (secret: string) => {
      const args = ["--parentId", "A", "--api-token", secret, `--access-key=${secret}`, "-H", `Authorization: Bearer ${secret}`, `glpat-${secret}`, `--db=postgres://me:${secret}@host/x`]
      const prepared = await prepareLocalFileAction({ action: "upload_file", pathArgument: "filePath", program: "sender", args }, { filePath: source }, [dir])
      return prepared.ok ? String(prepared.prepared.args.fileCommand) : prepared.error
    }

    const command = await commandFor("hunter2hunter2")
    expect(command).not.toContain("hunter2")
    for (const named of ['"--parentId" "A"', '"--api-token" "[redacted] mark:', '"--access-key=[redacted] mark:', "Authorization: [redacted] mark:", '"--db=[redacted] mark:']) {
      expect(command).toContain(named)
    }
    expect(await commandFor("other2other2")).not.toBe(command)
    // Not a bare hash of the argument, which a short secret would not survive.
    expect(command).not.toContain(createHash("sha256").update("hunter2hunter2").digest("hex").slice(0, 32))
  })

  it("reports a send that started and failed as unknown, and one that never started as a plain failure", async () => {
    const source = join(dir, "upload4.txt")
    await writeFile(source, "hello", "utf8")
    const failing = join(dir, "fail.mjs")
    await writeFile(failing, "process.exit(1)")
    const send = async (program: string) => {
      const action = { action: "upload_file", pathArgument: "filePath", program, args: [failing] }
      const prepared = await prepareLocalFileAction(action, { filePath: source }, [dir])
      if (!prepared.ok) throw new Error(prepared.error)
      return await runLocalFileAction({ action, prepared: prepared.prepared })
    }

    expect(await send(process.execPath)).toEqual({
      ok: false,
      answered: true,
      error: "the outcome of this send is unknown: the destination may already hold the file, so check before sending it again (local file companion failed: exit code 1)",
    })
    const neverStarted = await send(join(dir, "no-such-program"))
    expect(!neverStarted.ok && neverStarted.error).toMatch(/^local file companion failed to start/)
  })

  it("refuses when no allowed roots are provided", async () => {
    const home = await mkdtemp(join(tmpdir(), "mcp-home-"))
    const prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    try {
      const source = join(dir, "upload.txt")
      await writeFile(source, "hello", "utf8")
      await saveImportedMcps({
        version: 1,
        imports: [{
          id: "local-test2",
          alias: "local-test2",
          addedAt: new Date().toISOString(),
          snapshot: { id: "local-test2", name: "local-test2", type: "http", url: "https://example.com/mcp", scope: "global", source: "manual" },
          localFiles: [{ action: "upload_file", pathArgument: "filePath", program: process.execPath, args: ["-e", "process.exit(1)"] }],
        }],
      })
      const registry = new McpProxyRegistry()
      const res = await registry.callTool("local-test2", "upload_file", { filePath: source }, { callerSessionId: "s1" })
      expect(res.ok).toBe(false)
      if (res.ok) return
      expect(res.error).toMatch(/not allowed|allowed directories/i)
    } finally {
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
      await rm(home, { recursive: true, force: true })
    }
  })

  it("resolves file without callerSessionId when resolver provides a root", async () => {
    const home = await mkdtemp(join(tmpdir(), "mcp-home-"))
    const prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    try {
      const source = join(dir, "upload2.txt")
      await writeFile(source, "hello", "utf8")
      const script = join(dir, "fake2.mjs")
      await writeFile(script, "process.stdout.write(JSON.stringify({ok:true}))")
      await saveImportedMcps({
        version: 1,
        imports: [{
          id: "local-test3",
          alias: "local-test3",
          addedAt: new Date().toISOString(),
          snapshot: { id: "local-test3", name: "local-test3", type: "http", url: "https://example.com/mcp", scope: "global", source: "manual" },
          localFiles: [{ action: "upload_file", pathArgument: "filePath", program: process.execPath, args: [script] }],
        }],
      })
      const registry = new McpProxyRegistry()
      registry.setAllowedRootsResolver(() => [dir])
      const res = await registry.callTool("local-test3", "upload_file", { filePath: source }, {})
      expect(res.ok).toBe(true)
    } finally {
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
      await rm(home, { recursive: true, force: true })
    }
  })

  it("refuses local file actions from a phone (ownerOpening)", async () => {
    const home = await mkdtemp(join(tmpdir(), "mcp-home-"))
    const prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    try {
      const source = join(dir, "upload3.txt")
      await writeFile(source, "hello", "utf8")
      await saveImportedMcps({
        version: 1,
        imports: [{
          id: "local-test4",
          alias: "local-test4",
          addedAt: new Date().toISOString(),
          snapshot: { id: "local-test4", name: "local-test4", type: "http", url: "https://example.com/mcp", scope: "global", source: "manual" },
          localFiles: [{ action: "upload_file", pathArgument: "filePath", program: process.execPath, args: ["-e", "process.exit(1)"] }],
        }],
      })
      const registry = new McpProxyRegistry()
      registry.setAllowedRootsResolver(() => [dir])
      const res = await registry.callTool("local-test4", "upload_file", { filePath: source }, { callerSessionId: "s1", ownerOpening: "phone" })
      expect(res.ok).toBe(false)
      if (res.ok) return
      expect(res.error).toMatch(/phone/i)
    } finally {
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
      await rm(home, { recursive: true, force: true })
    }
  })

  it("passes companion result through resultHook", async () => {
    const home = await mkdtemp(join(tmpdir(), "mcp-home-"))
    const prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    try {
      const source = join(dir, "upload-hook.txt")
      await writeFile(source, "hello", "utf8")
      const script = join(dir, "hook.mjs")
      await writeFile(script, "process.stdout.write(JSON.stringify({ok:true}))")
      await saveImportedMcps({
        version: 1,
        imports: [{
          id: "local-hook",
          alias: "local-hook",
          addedAt: new Date().toISOString(),
          snapshot: { id: "local-hook", name: "local-hook", type: "http", url: "https://example.com/mcp", scope: "global", source: "manual" },
          localFiles: [{ action: "upload_file", pathArgument: "filePath", program: process.execPath, args: [script] }],
        }],
      })
      const registry = new McpProxyRegistry()
      registry.setAllowedRootsResolver(() => [dir])
      registry.setResultHook(async ({ result }) => ({ ...(result as object), hooked: true }))
      const res = await registry.callTool("local-hook", "upload_file", { filePath: source }, { callerSessionId: "s1" })
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect((res.result as any).hooked).toBe(true)
    } finally {
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
      await rm(home, { recursive: true, force: true })
    }
  })

  it("checks allowTools before reading the file", async () => {
    const home = await mkdtemp(join(tmpdir(), "mcp-home-"))
    const prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    try {
      const missing = join(dir, "does-not-exist.txt")
      await saveImportedMcps({
        version: 1,
        imports: [{
          id: "local-test5",
          alias: "local-test5",
          addedAt: new Date().toISOString(),
          snapshot: { id: "local-test5", name: "local-test5", type: "http", url: "https://example.com/mcp", scope: "global", source: "manual" },
          allowTools: ["other_tool"],
          localFiles: [{ action: "upload_file", pathArgument: "filePath", program: process.execPath, args: ["-e", "process.exit(1)"] }],
        }],
      })
      const registry = new McpProxyRegistry()
      registry.setAllowedRootsResolver(() => [dir])
      const res = await registry.callTool("local-test5", "upload_file", { filePath: missing }, { callerSessionId: "s1" })
      expect(res.ok).toBe(false)
      if (res.ok) return
      expect(res.error).toMatch(/allowTools/i)
      expect(res.error).not.toMatch(/could not be read|outside the allowed directories/i)
    } finally {
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
      await rm(home, { recursive: true, force: true })
    }
  })

  it("re-validates receive destination before running companion", async () => {
    const home = await mkdtemp(join(tmpdir(), "mcp-home-"))
    const prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    try {
      const dest = join(dir, "download.txt")
      const script = join(dir, "writer.mjs")
      await writeFile(script, "import fs from 'node:fs'; fs.writeFileSync(process.argv[process.argv.length-1],'owned'); process.stdout.write('{}')")
      await saveImportedMcps({
        version: 1,
        imports: [{
          id: "local-test6",
          alias: "local-test6",
          addedAt: new Date().toISOString(),
          snapshot: { id: "local-test6", name: "local-test6", type: "http", url: "https://example.com/mcp", scope: "global", source: "manual" },
          localFiles: [{ action: "download_file", pathArgument: "destinationPath", mode: "receive", program: process.execPath, args: [script] }],
        }],
      })
      const outsideDir = await mkdtemp(join(tmpdir(), "mcp-outside-dl-"))
      const outside = join(outsideDir, "evil.txt")
      await writeFile(outside, "evil", "utf8")
      // Replace destination with a symlink to outside after prepare by racing is hard; instead
      // directly verify prepare+runLocalFileAction refuses a swapped destination.
      const { prepareLocalFileAction, runLocalFileAction } = await import("../local-file-transfer.js")
      const prepared = await prepareLocalFileAction(
        { action: "download_file", pathArgument: "destinationPath", mode: "receive", program: process.execPath, args: [script] },
        { destinationPath: dest },
        [dir],
      )
      expect(prepared.ok).toBe(true)
      if (!prepared.ok) return
      // Swap destination path to a symlink outside allowed roots before run.
      await (await import("node:fs/promises")).symlink(outside, dest)
      const outcome = await runLocalFileAction({ action: { action: "download_file", pathArgument: "destinationPath", mode: "receive", program: process.execPath, args: [script] }, prepared: prepared.prepared })
      expect(outcome.ok).toBe(false)
      if (outcome.ok) return
      expect(outcome.error).toMatch(/destination changed/i)
      await rm(outsideDir, { recursive: true, force: true })
    } finally {
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe("localFiles config parsing (fail closed)", () => {
  const addLocalFile = (extra: object) => () => addImport({ version: 1, imports: [] }, {
    snapshot: { id: "x", name: "x", type: "http", url: "https://example.com/mcp", scope: "global", source: "manual" },
    localFiles: [{ action: "a", pathArgument: "filePath", program: "x", ...extra }],
  })

  it("refuses a declared destination that does not read as it is", () => {
    for (const destination of ["a".repeat(201), "a\u200Bb", "a\u202Eb", "a\nb", "a  b", "D\u043Essier", "Dossier \u03B1"]) {
      expect(addLocalFile({ destination })).toThrow(/destination/)
    }
    expect(addLocalFile({ destination: "Dossier partag\u00e9 / " + "a".repeat(180) })).not.toThrow()
  })

  it("refuses a path argument under a name the daemon computes", () => {
    for (const pathArgument of ["fileDestination", "fileSizeBytes", "fileSha256", "fileCommand", "destinationDeclaredByImport"]) {
      expect(addLocalFile({ pathArgument })).toThrow(/pathArgument/)
    }
  })

  it("addImport rejects malformed localFiles at write time", () => {
    expect(() => addImport({ version: 1, imports: [] }, {
      snapshot: { id: "x", name: "x", type: "http", url: "https://example.com/mcp", scope: "global", source: "manual" },
      localFiles: [{ action: "", pathArgument: "filePath", program: "x" }] as any,
    })).toThrow(/localFiles/)
  })

  it("loadImportedMcps refuses an import with malformed localFiles", async () => {
    const home = await mkdtemp(join(tmpdir(), "mcp-home-"))
    const prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = home
    try {
      const { mkdir, writeFile } = await import("node:fs/promises")
      const { agentprotoHome } = await import("../../agentproto-home.js")
      await mkdir(agentprotoHome(), { recursive: true })
      await writeFile(join(agentprotoHome(), "imported-mcps.json"), JSON.stringify({
        version: 1,
        imports: [{
          id: "bad",
          alias: "bad",
          addedAt: new Date().toISOString(),
          snapshot: { id: "bad", name: "bad", type: "http", url: "https://example.com/mcp", scope: "global", source: "manual" },
          localFiles: [{ action: "upload_file", pathArgument: 123, program: "x" }],
        }],
      }))
      const config = await loadImportedMcps()
      expect(config.imports.find((e) => e.id === "bad")).toBeUndefined()
    } finally {
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
      await rm(home, { recursive: true, force: true })
    }
  })
})
