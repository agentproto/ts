import { createHash, randomBytes } from "node:crypto"
import { appendFile, mkdtemp, open, rm, writeFile } from "node:fs/promises"
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { prepareLocalFileAction, runLocalFileAction } from "../local-file-transfer.js"
import { runDriveUpload } from "../modern/drive-upload-companion.js"

const TOKEN = "test-access-value-123"
const MIB = 1024 * 1024

interface Seen {
  method: string
  url: string
  headers: IncomingHttpHeaders
  length: number
  /** First bytes of the body, to check where a resumed upload restarts. */
  head: Buffer
  body: string
}

/** Returns true when it answered (or deliberately left the request open). */
type Override = (seen: Seen, res: ServerResponse) => boolean | Promise<boolean>

interface Fake {
  base: string
  requests: Seen[]
  /** SHA-256 of the bytes Drive would have stored, in offset order. */
  stored: () => string
  close: () => Promise<void>
}

let dir: string
const fakes: Fake[] = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "drive-companion-"))
})

afterEach(async () => {
  await Promise.all(fakes.splice(0).map((f) => f.close()))
  await rm(dir, { recursive: true, force: true })
})

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function fakeDrive(override?: Override): Promise<Fake> {
  const requests: Seen[] = []
  const hash = createHash("sha256")
  let storedBytes = 0
  let base = ""
  const server = createServer((req, res) => {
    const parts: Buffer[] = []
    req.on("data", (part: Buffer) => parts.push(part))
    req.on("end", async () => {
      const body = Buffer.concat(parts)
      const seen: Seen = {
        method: req.method!,
        url: req.url!,
        headers: req.headers,
        length: body.length,
        head: Buffer.from(body.subarray(0, 32)),
        body: req.method === "POST" ? body.toString("utf8") : "",
      }
      requests.push(seen)
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(req.headers["content-range"] ?? "")
      const accept = (upTo: number) => {
        const start = Number(range![1])
        hash.update(body.subarray(storedBytes - start, upTo - start))
        storedBytes = upTo
      }
      if (override && (await override(seen, res))) {
        // A test that answered 308 itself says how much was kept.
        const kept = /^bytes=0-(\d+)$/.exec(String(res.getHeader("range") ?? ""))
        if (range && kept) accept(Number(kept[1]) + 1)
        return
      }
      if (req.method === "POST") {
        res.writeHead(200, { location: `${base}/upload/session/1` }).end()
        return
      }
      const total = Number(req.headers["content-range"]!.split("/")[1])
      if (range) accept(Number(range[2]) + 1)
      if (storedBytes < total) {
        res.writeHead(308, { range: `bytes=0-${storedBytes - 1}` }).end()
      } else {
        res.writeHead(200).end(JSON.stringify({ id: "file-1", name: "stored-name", mimeType: "text/plain" }))
      }
    })
  })
  base = await listen(server)
  const fake: Fake = {
    base,
    requests,
    stored: () => hash.copy().digest("hex"),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
  fakes.push(fake)
  return fake
}

async function run(source: string, base: string, extra: string[] = [], onBodyBuffer?: (n: number) => void) {
  let stdout = ""
  let stderr = ""
  const code = await runDriveUpload(
    ["--parentId", "folder-1", "--tokenEnv", "DRIVE_TOKEN", "--baseUrl", base, "--sourcePath", source, ...extra],
    {
      env: { DRIVE_TOKEN: TOKEN },
      stdout: (t) => (stdout += t),
      stderr: (t) => (stderr += t),
      onBodyBuffer,
    },
  )
  return { code, stdout, stderr }
}

async function smallFile(content = "hello drive"): Promise<string> {
  const path = join(dir, "note.txt")
  await writeFile(path, content)
  return path
}

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex")

async function bigFile(size: number): Promise<{ path: string; sha256: string }> {
  const path = join(dir, "big.bin")
  const handle = await open(path, "w")
  const hash = createHash("sha256")
  try {
    for (let written = 0; written < size; ) {
      const block = randomBytes(Math.min(MIB, size - written))
      await handle.write(block)
      hash.update(block)
      written += block.length
    }
  } finally {
    await handle.close()
  }
  return { path, sha256: hash.digest("hex") }
}

function expectFailure(result: { code: number; stdout: string; stderr: string }, message: RegExp) {
  expect(result.code).not.toBe(0)
  expect(result.stdout).toBe("")
  expect(result.stderr).toMatch(message)
  expect(result.stderr).not.toContain(TOKEN)
}

describe("drive upload companion", () => {
  it("uploads a small file in one chunk with the exact requests", async () => {
    const drive = await fakeDrive()
    const source = await smallFile()
    const result = await run(source, drive.base, ["--expectSize", "11", "--expectSha256", sha("hello drive")])

    expect(result).toMatchObject({ code: 0, stderr: "" })
    expect(JSON.parse(result.stdout)).toEqual({ id: "file-1", name: "stored-name", size: 11, mimeType: "text/plain" })
    expect(drive.requests).toHaveLength(2)
    const [start, put] = drive.requests as [Seen, Seen]
    expect(start.method).toBe("POST")
    expect(start.url).toBe("/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true")
    expect(start.headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(start.headers["x-upload-content-length"]).toBe("11")
    expect(start.headers["x-upload-content-type"]).toBe("text/plain")
    expect(JSON.parse(start.body)).toEqual({ name: "note.txt", parents: ["folder-1"] })
    expect(put.method).toBe("PUT")
    expect(put.url).toBe("/upload/session/1")
    expect(put.headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(put.headers["content-range"]).toBe("bytes 0-10/11")
    expect(drive.stored()).toBe(sha("hello drive"))
  })

  it("streams a 96 MB file in chunks that tile it exactly", async () => {
    const size = 96 * 1000 * 1000
    const chunk = 16 * MIB
    const { path, sha256 } = await bigFile(size)
    const drive = await fakeDrive()
    let largestBuffer = 0
    let bufferedTotal = 0
    const result = await run(path, drive.base, [], (n) => {
      largestBuffer = Math.max(largestBuffer, n)
      bufferedTotal += n
    })

    expect(result.code).toBe(0)
    const puts = drive.requests.filter((r) => r.method === "PUT")
    expect(puts).toHaveLength(Math.ceil(size / chunk))
    let next = 0
    for (const put of puts) {
      const [, first, last, total] = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(put.headers["content-range"]!)!
      expect(Number(first)).toBe(next)
      expect(Number(total)).toBe(size)
      expect(put.length).toBe(Number(last) - Number(first) + 1)
      next = Number(last) + 1
    }
    expect(next).toBe(size)
    expect(largestBuffer).toBeLessThanOrEqual(64 * 1024)
    expect(bufferedTotal).toBe(size)
    expect(drive.stored()).toBe(sha256)
  }, 60_000)

  it("resumes at the offset given by a 308", async () => {
    const chunk = 256 * 1024
    const { path, sha256 } = await bigFile(3 * chunk)
    const kept = 100_000
    let cut = false
    const drive = await fakeDrive((seen, res) => {
      if (seen.method !== "PUT" || cut) return false
      cut = true
      res.setHeader("range", `bytes=0-${kept - 1}`)
      res.writeHead(308).end()
      return true
    })
    const result = await run(path, drive.base, ["--chunkBytes", String(chunk)])

    expect(result.code).toBe(0)
    const resumed = drive.requests[2]!
    expect(resumed.headers["content-range"]).toBe(`bytes ${kept}-${kept + chunk - 1}/${3 * chunk}`)
    const file = await open(path)
    const expected = Buffer.alloc(32)
    await file.read(expected, 0, 32, kept)
    await file.close()
    expect(resumed.head).toEqual(expected)
    expect(drive.stored()).toBe(sha256)
  })

  it("gives up after three retries without full progress", async () => {
    const drive = await fakeDrive((seen, res) => {
      if (seen.method !== "PUT") return false
      res.writeHead(308).end()
      return true
    })
    expectFailure(await run(await smallFile(), drive.base), /after 3 retries/)
    expect(drive.requests.filter((r) => r.method === "PUT")).toHaveLength(4)
  })

  it.each(["POST", "PUT"])("stops on a 401 to the %s and never prints the token", async (method) => {
    const drive = await fakeDrive((seen, res) => {
      if (seen.method !== method) return false
      res.writeHead(401).end(`invalid token ${TOKEN}`)
      return true
    })
    expectFailure(await run(await smallFile(), drive.base), /access token has expired or was revoked/)
    expect(drive.requests).toHaveLength(method === "POST" ? 1 : 2)
  })

  it.each([
    ["--expectSize", "12"],
    ["--expectSha256", "0".repeat(64)],
  ])("refuses a wrong %s before any request", async (flag, value) => {
    const drive = await fakeDrive()
    expectFailure(await run(await smallFile(), drive.base, [flag, value]), /nothing was sent/)
    expect(drive.requests).toHaveLength(0)
  })

  it("refuses a second --sourcePath before any request", async () => {
    const drive = await fakeDrive()
    const source = await smallFile()
    expectFailure(await run(source, drive.base, ["--sourcePath", source]), /more than once/)
    expect(drive.requests).toHaveLength(0)
  })

  it.each(["POST", "PUT"])("does not follow a 307 answered to the %s", async (method) => {
    const other = await fakeDrive()
    const drive = await fakeDrive((seen, res) => {
      if (seen.method !== method) return false
      res.writeHead(307, { location: `${other.base}/elsewhere` }).end()
      return true
    })
    expectFailure(await run(await smallFile(), drive.base), /redirect \(HTTP 307\); it was not followed/)
    expect(other.requests).toHaveLength(0)
  })

  it("refuses an upload session address on another host", async () => {
    const other = await fakeDrive()
    const drive = await fakeDrive((seen, res) => {
      res.writeHead(200, { location: `${other.base}/upload/session/1` }).end()
      return true
    })
    expectFailure(await run(await smallFile(), drive.base), /another host/)
    expect(drive.requests).toHaveLength(1)
    expect(other.requests).toHaveLength(0)
  })

  it("reports failure when the file changes during the transfer", async () => {
    const source = await smallFile()
    const drive = await fakeDrive(async (seen) => {
      if (seen.method === "PUT") await appendFile(source, "!")
      return false
    })
    expectFailure(await run(source, drive.base), /approved version was uploaded \(id file-1\).*no longer matches/)
  })

  it("sends the verified bytes when the source is swapped and restored", async () => {
    const source = await smallFile()
    const drive = await fakeDrive(async (seen) => {
      await writeFile(source, seen.method === "POST" ? "other bytes" : "hello drive")
      return false
    })
    const result = await run(source, drive.base, ["--expectSha256", sha("hello drive")])

    expect(result.code).toBe(0)
    expect(drive.stored()).toBe(sha("hello drive"))
  })

  it("fails before any request when the temporary directory cannot be used", async () => {
    const drive = await fakeDrive()
    const source = await smallFile()
    const previous = process.env.TMPDIR
    process.env.TMPDIR = join(dir, "missing")
    try {
      expectFailure(await run(source, drive.base), /temporary copy.*nothing was sent/)
    } finally {
      if (previous === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previous
    }
    expect(drive.requests).toHaveLength(0)
  })

  it("stops at the deadline against a stalled server", async () => {
    const drive = await fakeDrive((seen) => seen.method === "PUT")
    expectFailure(await run(await smallFile(), drive.base, ["--deadlineMs", "300"]), /before the deadline/)
  })

  it("runs as a program under the daemon spawn contract", async () => {
    const drive = await fakeDrive()
    const source = await smallFile()
    const companion = fileURLToPath(new URL("../modern/drive-upload-companion.ts", import.meta.url))
    const action = {
      action: "create_file",
      pathArgument: "filePath",
      program: process.execPath,
      args: [
        "--experimental-strip-types",
        companion,
        "--parentId",
        "folder-1",
        "--tokenEnv",
        "DRIVE_TOKEN",
        "--baseUrl",
        drive.base,
      ],
      accessEnv: "DRIVE_TOKEN",
    }
    const prepared = await prepareLocalFileAction(action, { filePath: source }, [dir])
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const outcome = await runLocalFileAction({ action, prepared: prepared.prepared, accessToken: TOKEN })

    expect(outcome).toMatchObject({ ok: true })
    if (!outcome.ok) return
    const result = outcome.result as { content: Array<{ text: string }> }
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      id: "file-1",
      name: "stored-name",
      size: 11,
      mimeType: "text/plain",
    })
    expect(drive.requests[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(drive.stored()).toBe(sha("hello drive"))
  }, 30_000)
})
