/**
 * Tests for registerFsTools' file_read encoding param.
 *
 * Regression: file_read used to always decode as UTF-8, which replaces
 * invalid byte sequences with U+FFFD — corrupting any binary file (a PNG's
 * 0x89 header byte, for instance). encoding: "base64" must round-trip
 * binary content byte-for-byte; the default stays "utf8" (unchanged).
 *
 * Runs fully in-process — no daemon needed.
 */

import { HOST_CALLER } from "../permissions/caller-scope.js"
import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"

import { registerFsTools } from "../fs-tools.js"

let tmp: string

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "fs-tools-test-"))
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

async function makeSetup() {
  const server = new McpServer({ name: "test-fs", version: "0.0.1" })
  registerFsTools(server, { workspace: tmp, callerScope: HOST_CALLER })

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test-client", version: "0.0.1" })
  await client.connect(clientTransport)

  const cleanup = async () => {
    await client.close()
  }

  return { client, cleanup }
}

function textOf(result: unknown): string {
  return (
    (result as { content: Array<{ type: string; text: string }> }).content[0]!.text
  )
}

describe("file_read — encoding", () => {
  it("defaults to utf8 (unchanged behavior)", async () => {
    const { client, cleanup } = await makeSetup()
    writeFileSync(join(tmp, "hello.txt"), "héllo world", "utf8")

    const result = await client.callTool({ name: "file_read", arguments: { path: "hello.txt" } })
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toBe("héllo world")

    await cleanup()
  })

  it("explicit utf8 matches the default", async () => {
    const { client, cleanup } = await makeSetup()
    writeFileSync(join(tmp, "hello.txt"), "hello world", "utf8")

    const result = await client.callTool({
      name: "file_read",
      arguments: { path: "hello.txt", encoding: "utf8" },
    })
    expect(textOf(result)).toBe("hello world")

    await cleanup()
  })

  it("base64 round-trips binary content byte-for-byte", async () => {
    const { client, cleanup } = await makeSetup()
    // A minimal 1x1 PNG — real binary bytes including 0x89, which UTF-8
    // decoding mangles into U+FFFD (the exact corruption this fix prevents).
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAAA3NCSVQICAjb4U/gAAAADUlEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC",
      "base64",
    )
    writeFileSync(join(tmp, "pixel.png"), png)

    const result = await client.callTool({
      name: "file_read",
      arguments: { path: "pixel.png", encoding: "base64" },
    })
    expect(result.isError).toBeFalsy()
    const roundTripped = Buffer.from(textOf(result), "base64")
    expect(roundTripped.equals(png)).toBe(true)
    // The PNG signature bytes (0x89 'P' 'N' 'G' ...) survive intact.
    expect(roundTripped.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    await cleanup()
  })

  it("utf8 decoding of the same binary file corrupts the PNG signature (proves the bug the fix avoids)", async () => {
    const { client, cleanup } = await makeSetup()
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAAA3NCSVQICAjb4U/gAAAADUlEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC",
      "base64",
    )
    writeFileSync(join(tmp, "pixel.png"), png)

    const result = await client.callTool({ name: "file_read", arguments: { path: "pixel.png" } })
    const utf8Text = textOf(result)
    // 0x89 is not valid standalone UTF-8 — it round-trips as U+FFFD, not 0x89.
    expect(utf8Text.charCodeAt(0)).toBe(0xfffd)
    expect(Buffer.from(utf8Text, "utf8").subarray(0, 4)).not.toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    )

    await cleanup()
  })
})

describe("file_delete — description and behavior", () => {
  it("says a directory is deleted recursively, and does so", async () => {
    const { client, cleanup } = await makeSetup()
    const { tools } = await client.listTools()
    const description = tools.find(t => t.name === "file_delete")?.description ?? ""
    expect(description).toMatch(/recursive/i)
    expect(description).not.toMatch(/empty directory/i)

    mkdirSync(join(tmp, "dir", "sub"), { recursive: true })
    writeFileSync(join(tmp, "dir", "sub", "a.txt"), "x", "utf8")
    const result = await client.callTool({ name: "file_delete", arguments: { path: "dir" } })
    expect(result.isError).toBeFalsy()
    expect(existsSync(join(tmp, "dir"))).toBe(false)

    await cleanup()
  })
})

describe("path confinement — symlink real-destination checks", () => {
  it("refuses read through a symlink that points outside the workspace", async () => {
    const { client, cleanup } = await makeSetup()
    const outside = mkdtempSync(join(tmpdir(), "fs-tools-outside-"))
    try {
      writeFileSync(join(outside, "secret.txt"), "TOP-SECRET", "utf8")
      symlinkSync(join(outside, "secret.txt"), join(tmp, "leak.txt"))

      const result = await client.callTool({ name: "file_read", arguments: { path: "leak.txt" } })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toMatch(/escapes the workspace/)
    } finally {
      rmSync(outside, { recursive: true, force: true })
      await cleanup()
    }
  })

  it("refuses write through a symlink that points outside the workspace and writes zero bytes", async () => {
    const { client, cleanup } = await makeSetup()
    const outside = mkdtempSync(join(tmpdir(), "fs-tools-outside-"))
    try {
      const target = join(outside, "target.txt")
      writeFileSync(target, "original", "utf8")
      symlinkSync(target, join(tmp, "link.txt"))

      const result = await client.callTool({
        name: "file_write",
        arguments: { path: "link.txt", content: "pwned" },
      })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toMatch(/escapes the workspace/)
      // The outside file must not be created or modified.
      expect(readFileSync(target, "utf8")).toBe("original")
    } finally {
      rmSync(outside, { recursive: true, force: true })
      await cleanup()
    }
  })

  it("refuses a new file under a symlinked parent that resolves outside the workspace", async () => {
    const { client, cleanup } = await makeSetup()
    const outside = mkdtempSync(join(tmpdir(), "fs-tools-outside-"))
    try {
      symlinkSync(outside, join(tmp, "escape-dir"))

      const result = await client.callTool({
        name: "file_write",
        arguments: { path: "escape-dir/new.txt", content: "pwned" },
      })
      expect(result.isError).toBe(true)
      expect(textOf(result)).toMatch(/escapes the workspace/)
      expect(existsSync(join(outside, "new.txt"))).toBe(false)
    } finally {
      rmSync(outside, { recursive: true, force: true })
      await cleanup()
    }
  })

  it("allows a symlink that stays inside the workspace", async () => {
    const { client, cleanup } = await makeSetup()
    writeFileSync(join(tmp, "real.txt"), "hello", "utf8")
    symlinkSync(join(tmp, "real.txt"), join(tmp, "alias.txt"))

    const read = await client.callTool({ name: "file_read", arguments: { path: "alias.txt" } })
    expect(read.isError).toBeFalsy()
    expect(textOf(read)).toBe("hello")

    const write = await client.callTool({
      name: "file_write",
      arguments: { path: "alias.txt", content: "updated" },
    })
    expect(write.isError).toBeFalsy()
    expect(readFileSync(join(tmp, "real.txt"), "utf8")).toBe("updated")

    await cleanup()
  })

  it("accepts a workspace root that is itself a symlink", async () => {
    const real = mkdtempSync(join(tmpdir(), "fs-tools-realroot-"))
    const link = join(tmpdir(), `fs-tools-rootlink-${Date.now()}`)
    symlinkSync(real, link)
    try {
      const server = new McpServer({ name: "test-fs", version: "0.0.1" })
      registerFsTools(server, { workspace: link, callerScope: HOST_CALLER })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await server.connect(serverTransport)
      const client = new Client({ name: "test-client", version: "0.0.1" })
      await client.connect(clientTransport)

      writeFileSync(join(real, "ok.txt"), "ok", "utf8")
      const result = await client.callTool({ name: "file_read", arguments: { path: "ok.txt" } })
      expect(result.isError).toBeFalsy()
      expect(textOf(result)).toBe("ok")
      await client.close()
    } finally {
      rmSync(link, { recursive: true, force: true })
      rmSync(real, { recursive: true, force: true })
    }
  })

  it("refuses a dangling symlink", async () => {
    const { client, cleanup } = await makeSetup()
    symlinkSync(join(tmp, "no-such-target"), join(tmp, "dangling.txt"))

    const read = await client.callTool({ name: "file_read", arguments: { path: "dangling.txt" } })
    expect(read.isError).toBe(true)
    expect(textOf(read)).toMatch(/escapes the workspace/)

    const write = await client.callTool({
      name: "file_write",
      arguments: { path: "dangling.txt", content: "x" },
    })
    expect(write.isError).toBe(true)
    expect(existsSync(join(tmp, "no-such-target"))).toBe(false)

    await cleanup()
  })
})
