import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { McpProxyRegistry } from "../proxy.js"
import { saveImportedMcps } from "../imports.js"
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

    const prepared = await prepareLocalFileAction(
      {
        action: "create_file",
        pathArgument: "filePath",
        program: process.execPath,
        args: [script],
        accessEnv: "TEST_ACCESS",
      },
      { filePath: source, name: "hello.txt" },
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
})
