/**
 * `page_render`: the path matrix, the address matrix, the output rules, and the
 * engine's lifecycle (timeout, missing binary, one render at a time, rate
 * limit). The engine is a fake here, so every byte the tool writes is one this
 * file chose; `page-render.mac.test.ts` covers the real browser.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createChromeEngine } from "../chrome-render.js"
import { RenderError } from "../errors.js"
import type { RenderEngine, RenderJob } from "../job.js"
import {
  pageRenderGuard,
  RENDER_RATE_LIMIT,
  registerPageRenderTools,
  resetPageRenderState,
  safeUrlForLog,
  type RegisterPageRenderOptions,
} from "../page-render.js"
import { looksLikeHtml, resolveOutName, resolvePageFile } from "../page-source.js"
import { isPrivateAddress, resolveRenderUrl } from "../page-url.js"

const SESSION = "sess_test"
const PUBLIC_V4 = "93.184.216.34"

type ToolResult = { content: Array<{ text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean }

let root: string
let workRoot: string
let roots: string[]

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "page-render-test-")))
  workRoot = join(root, "work")
  await mkdir(workRoot)
  await mkdir(join(root, "extra"))
  roots = [root]
  resetPageRenderState()
})

afterEach(async () => {
  for (const dir of roots) await rm(dir, { recursive: true, force: true })
})

function pngOf(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33)
  bytes.writeUInt32BE(0x89504e47, 0)
  bytes.writeUInt32BE(0x0d0a1a0a, 4)
  bytes.writeUInt32BE(13, 8)
  bytes.write("IHDR", 12, "latin1")
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

const PDF = Buffer.from("%PDF-1.4\n%fake\n")

interface Harness {
  call(input: Record<string, unknown>): Promise<ToolResult>
  jobs: RenderJob[]
}

function harness(engine: RenderEngine, overrides: Partial<RegisterPageRenderOptions> = {}): Harness {
  const jobs: RenderJob[] = []
  const tools = new Map<string, (input: never) => Promise<ToolResult>>()
  const server = {
    tool(name: string, _description: string, _schema: unknown, handler: (input: never) => Promise<ToolResult>) {
      tools.set(name, handler)
    },
  } as unknown as McpServer
  registerPageRenderTools(server, {
    workspace: workRoot,
    sessions: { get: id => (id === SESSION ? { cwd: root } : undefined) },
    callerSessionId: SESSION,
    engine: job => {
      jobs.push(job)
      return engine(job)
    },
    log: () => undefined,
    makeWorkDir: () => mkdtemp(join(workRoot, "call-")),
    networkDenied: () => false,
    ...overrides,
  })
  return {
    jobs,
    call: async input => {
      const handler = tools.get("page_render")
      if (!handler) throw new Error("page_render was not registered")
      return handler(input as never)
    },
  }
}

/** Writes a real PNG/PDF for the job, the way the daemon's engine does. */
const writingEngine: RenderEngine = async job => {
  if (job.format === "pdf") {
    await writeFile(job.outputPath, PDF)
    return { width: job.width, height: job.height }
  }
  const bytes = pngOf(job.width, job.fullPage ? 2000 : job.height)
  await writeFile(job.outputPath, bytes)
  return { width: job.width, height: job.fullPage ? 2000 : job.height }
}

async function page(name = "page.html", body = "<html><body>hi</body></html>"): Promise<string> {
  const path = join(root, name)
  await writeFile(path, body)
  return path
}

const code = (result: ToolResult): string | undefined =>
  result.isError ? /page_render: (render:[a-z_]+):/.exec(result.content[0]?.text ?? "")?.[1] : undefined

// ── Paths ─────────────────────────────────────────────────────────────────────

describe("page_render: which files", () => {
  it("renders a relative page into a relative path", async () => {
    await page("preview.html")
    const { call, jobs } = harness(writingEngine)
    const result = await call({ source: "preview.html", format: "png", out: "shot" })
    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toMatchObject({
      path: "shot.png",
      format: "png",
      bytes: 33,
      width: 1280,
      height: 800,
    })
    expect(await readFile(join(root, "shot.png"))).toEqual(pngOf(1280, 800))
    expect(jobs[0]?.source).toEqual({ kind: "file", path: join(root, "preview.html") })
    expect(jobs[0]?.profileDir.startsWith(workRoot)).toBe(true)
  })

  it("accepts an absolute path inside the working directory", async () => {
    const path = await page()
    const { call } = harness(writingEngine)
    const result = await call({ source: path, format: "png", out: "abs" })
    expect(code(result)).toBeUndefined()
    expect(result.structuredContent?.path).toBe("abs.png")
  })

  it("refuses a path that climbs out with ..", async () => {
    const { call } = harness(writingEngine)
    const result = await call({ source: "../outside.html", format: "png", out: "shot" })
    expect(code(result)).toBe("render:path_outside_workspace")
  })

  it("refuses a symlink that leads outside", async () => {
    const outside = join(root, "..", `outside-${process.pid}.html`)
    await writeFile(outside, "<html>outside</html>")
    roots.push(outside)
    await symlink(outside, join(root, "link.html"))
    const { call } = harness(writingEngine)
    const result = await call({ source: "link.html", format: "png", out: "shot" })
    expect(code(result)).toBe("render:path_outside_workspace")
  })

  it("refuses a directory", async () => {
    await mkdir(join(root, "folder"))
    const { call } = harness(writingEngine)
    expect(code(await call({ source: "folder", format: "png", out: "shot" }))).toBe("render:not_a_file")
  })

  it("refuses a binary file", async () => {
    await writeFile(join(root, "image.png"), pngOf(1, 1))
    const { call } = harness(writingEngine)
    expect(code(await call({ source: "image.png", format: "png", out: "shot" }))).toBe("render:not_html")
  })

  it("refuses a missing file", async () => {
    const { call } = harness(writingEngine)
    expect(code(await call({ source: "nope.html", format: "png", out: "shot" }))).toBe("render:not_a_file")
  })

  it("refuses a file:// URL outright", async () => {
    const path = await page()
    const { call } = harness(writingEngine)
    expect(code(await call({ source: `file://${path}`, format: "png", out: "shot" }))).toBe(
      "render:path_outside_workspace",
    )
  })

  it("refuses a page a node scope hides", async () => {
    const path = await realpath(await page())
    const { call } = harness(writingEngine, { visible: abs => abs !== path })
    expect(code(await call({ source: "page.html", format: "png", out: "shot" }))).toBe("render:path_denied")
  })

  it("refuses a page over 5 MB", async () => {
    await writeFile(join(root, "big.html"), `<html>${"a".repeat(6 * 1024 * 1024)}</html>`)
    const { call } = harness(writingEngine)
    expect(code(await call({ source: "big.html", format: "png", out: "shot" }))).toBe("render:too_large")
  })
})

describe("page_render: which paths the policy itself refuses", () => {
  it("refuses a page under a credential folder of a home, inside the root", async () => {
    const home = join(root, "home")
    const pagePath = join(home, ".ssh", "page.html")
    await mkdir(join(home, ".ssh"), { recursive: true })
    await writeFile(pagePath, "<html>secret</html>")
    await expect(resolvePageFile({ raw: ".ssh/page.html", root: home, home })).rejects.toMatchObject({
      code: "render:path_denied",
    })
  })

  it("refuses a page inside node_modules/.cache", async () => {
    const cache = join(root, "node_modules", ".cache")
    await mkdir(cache, { recursive: true })
    await writeFile(join(cache, "page.html"), "<html>cached</html>")
    await expect(resolvePageFile({ raw: "node_modules/.cache/page.html", root })).rejects.toMatchObject({
      code: "render:path_denied",
    })
  })

  it("refuses the agentproto home's secrets, while its worktrees stay readable", async () => {
    // The suite runs on a hermetic HOME, which is the home the daemon's own
    // policy (refuseSecretRead) judges: a real session lives under the real one.
    const home = homedir()
    const daemons = join(home, ".agentproto", "daemons")
    const worktree = join(home, ".agentproto", "worktrees", "wt")
    await mkdir(daemons, { recursive: true })
    await mkdir(worktree, { recursive: true })
    await writeFile(join(daemons, "page.html"), "<html>token</html>")
    await writeFile(join(worktree, "page.html"), "<html>work</html>")
    await expect(
      resolvePageFile({ raw: ".agentproto/daemons/page.html", root: home }),
    ).rejects.toMatchObject({ code: "render:path_denied" })
    await expect(resolvePageFile({ raw: ".agentproto/worktrees/wt/page.html", root: home })).resolves.toContain(
      "worktrees",
    )
  })

  it("refuses a keychain folder of a home", async () => {
    const home = join(root, "home")
    await mkdir(join(home, "Library", "Keychains"), { recursive: true })
    await writeFile(join(home, "Library", "Keychains", "page.html"), "<html>keys</html>")
    await expect(
      resolvePageFile({ raw: "Library/Keychains/page.html", root: home, home }),
    ).rejects.toMatchObject({ code: "render:path_denied" })
  })

  it("knows a doctype, a <html> tag, and the bytes of a binary", () => {
    expect(looksLikeHtml(Buffer.from("<!DOCTYPE html><p>x"))).toBe(true)
    expect(looksLikeHtml(Buffer.from("\ufeff\n  <html lang=\"en\">"))).toBe(true)
    expect(looksLikeHtml(Buffer.from("<p>no html tag</p>"))).toBe(false)
    expect(looksLikeHtml(pngOf(1, 1))).toBe(false)
  })
})

// ── Addresses ─────────────────────────────────────────────────────────────────

const publicLookup = async (): Promise<Array<{ address: string; family: number }>> => [
  { address: PUBLIC_V4, family: 4 },
]

const okFetch = async (): Promise<{
  status: number
  headers: { get(name: string): string | null }
  body: { cancel(): Promise<void> }
}> => ({ status: 200, headers: { get: () => null }, body: { cancel: async () => undefined } })

/** A page that redirects once, from `from` to `to`, and answers 200 after that. */
function redirecting(from: string, to: string) {
  return async (url: string) =>
    url === from
      ? {
          status: 302,
          headers: { get: (name: string) => (name === "location" ? to : null) },
          body: { cancel: async () => undefined },
        }
      : okFetch()
}

describe("page_render: which addresses", () => {
  it("accepts a public https page and pins the address it cleared", async () => {
    const resolved = await resolveRenderUrl({
      raw: "https://example.com/docs?x=1",
      allowPrivate: false,
      lookup: publicLookup,
      fetch: okFetch,
    })
    expect(resolved.url).toBe("https://example.com/docs?x=1")
    expect(resolved.hostPins).toEqual({ "example.com": PUBLIC_V4 })
  })

  it("accepts a public http page", async () => {
    const resolved = await resolveRenderUrl({
      raw: "http://example.com/",
      allowPrivate: false,
      lookup: publicLookup,
      fetch: okFetch,
    })
    expect(resolved.url).toBe("http://example.com/")
  })

  it.each([
    "http://127.0.0.1/",
    "http://192.168.1.1/",
    "http://[::1]/",
    "http://[fe80::1]/",
    "http://10.1.2.3/",
    "http://172.16.0.9/",
    "http://169.254.169.254/latest/meta-data",
    "http://[fd00::1]/",
    "http://printer.internal/",
    "http://nas.local/",
    "http://localhost:3000/",
    "https://user:pass@example.com/",
    "http://example.com:6379/",
    "http://example.com:22/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:7f00:1]/",
    "http://[::7f00:1]/",
    "http://[::]/",
    "http://[64:ff9b::7f00:1]/",
    "http://[2002:7f00:1::]/",
    "http://[fc00::1]/",
    "http://[fec0::1]/",
    "http://0.0.0.0/",
    "http://100.64.0.1/",
    "http://255.255.255.255/",
  ])("refuses %s", async raw => {
    await expect(
      resolveRenderUrl({ raw, allowPrivate: false, lookup: publicLookup, fetch: okFetch }),
    ).rejects.toMatchObject({ code: "render:url_denied" })
  })

  it("refuses a name that resolves to a private address", async () => {
    await expect(
      resolveRenderUrl({
        raw: "https://rebind.example.com/",
        allowPrivate: false,
        lookup: async () => [{ address: "10.0.0.5", family: 4 }],
        fetch: okFetch,
      }),
    ).rejects.toMatchObject({ code: "render:url_denied" })
  })

  it("refuses a public page that redirects to a private address", async () => {
    await expect(
      resolveRenderUrl({
        raw: "https://example.com/go",
        allowPrivate: false,
        lookup: publicLookup,
        fetch: redirecting("https://example.com/go", "http://127.0.0.1/admin"),
      }),
    ).rejects.toMatchObject({ code: "render:url_denied" })
  })

  it("follows a public redirect and renders the page it ends on", async () => {
    const resolved = await resolveRenderUrl({
      raw: "https://example.com/go",
      allowPrivate: false,
      lookup: publicLookup,
      fetch: redirecting("https://example.com/go", "https://cdn.example.net/landing"),
    })
    expect(resolved.url).toBe("https://cdn.example.net/landing")
    expect(Object.keys(resolved.hostPins).sort()).toEqual(["cdn.example.net", "example.com"])
  })

  it("stops a chain that loops", async () => {
    await expect(
      resolveRenderUrl({
        raw: "https://example.com/a",
        allowPrivate: false,
        lookup: publicLookup,
        fetch: redirecting("https://example.com/a", "https://example.com/a"),
      }),
    ).rejects.toMatchObject({ code: "render:url_denied" })
  })

  it("lets the operator's setting accept a development server on this machine", async () => {
    const resolved = await resolveRenderUrl({
      raw: "http://localhost:5173/",
      allowPrivate: true,
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
      fetch: okFetch,
    })
    expect(resolved.url).toBe("http://localhost:5173/")
    expect(resolved.hostPins).toEqual({ localhost: "127.0.0.1" })
  })

  it("refuses every URL of a session confined without a network", async () => {
    await page()
    const { call } = harness(writingEngine, { networkDenied: () => true })
    const result = await call({ source: "https://example.com/", format: "png", out: "shot" })
    expect(code(result)).toBe("render:url_denied")
  })

  it("judges an address the URL parser has already rewritten", async () => {
    // The parser folds the integer, octal and hex spellings of an IPv4 address
    // into a dotted quad, and writes a wrapped one in hex, before the daemon
    // sees it: the check has to read the bytes, not the text it was handed.
    for (const [raw, hostname] of [
      ["http://2130706433/", "127.0.0.1"],
      ["http://0x7f000001/", "127.0.0.1"],
      ["http://0177.0.0.1/", "127.0.0.1"],
      ["http://127.1/", "127.0.0.1"],
      ["http://[::ffff:127.0.0.1]/", "[::ffff:7f00:1]"],
    ] as const) {
      expect(new URL(raw).hostname, raw).toBe(hostname)
      await expect(
        resolveRenderUrl({ raw, allowPrivate: false, lookup: publicLookup, fetch: okFetch }),
        raw,
      ).rejects.toMatchObject({ code: "render:url_denied" })
    }
  })

  it("classifies an address from its bytes, whatever the spelling", () => {
    // The wrapped forms: IPv4-mapped, IPv4-compatible, NAT64 and 6to4, in the
    // hex spelling a URL carries and the dotted one a resolver answers.
    for (const address of [
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "[::ffff:7f00:1]",
      "::ffff:10.0.0.5",
      "::ffff:a00:5",
      "::ffff:192.168.1.1",
      "::ffff:c0a8:101",
      "::7f00:1",
      "::a00:1",
      "64:ff9b::7f00:1",
      "64:ff9b::10.0.0.1",
      "2002:7f00:1::",
      "2002:c0a8:101::1",
      "fc00::1",
      "fec0::1",
      "::",
      "0.0.0.0",
      "0.1.2.3",
      "100.64.0.1",
      "100.127.255.255",
      "255.255.255.255",
      "ff02::1",
    ]) {
      expect(isPrivateAddress(address), address).toBe(true)
    }
    for (const address of [
      "8.8.8.8",
      "1.1.1.1",
      PUBLIC_V4,
      "172.32.0.1",
      "100.128.0.1",
      "223.255.255.255",
      "::ffff:8.8.8.8",
      "::ffff:808:808",
      "64:ff9b::808:808",
      "2002:808:808::1",
      "2606:4700::1111",
    ]) {
      expect(isPrivateAddress(address), address).toBe(false)
    }
    // Text that is not an address at all is refused rather than passed.
    for (const text of ["", "example.com", "127.0.0.1.nip.io", "fe80::1%en0", "999.1.1.1"]) {
      expect(isPrivateAddress(text), text).toBe(true)
    }
  })

  it("refuses a name that answers with a wrapped private address", async () => {
    for (const address of ["::ffff:10.0.0.5", "::ffff:c0a8:101", "64:ff9b::7f00:1", "2002:7f00:1::"]) {
      await expect(
        resolveRenderUrl({
          raw: "https://rebind.example.com/",
          allowPrivate: false,
          lookup: async () => [{ address, family: 6 }],
          fetch: okFetch,
        }),
        address,
      ).rejects.toMatchObject({ code: "render:url_denied" })
    }
  })

  it("refuses a redirect that lands on a wrapped or rewritten address", async () => {
    for (const to of [
      "http://[::ffff:127.0.0.1]/admin",
      "http://[::ffff:7f00:1]/admin",
      "http://100.64.0.7/",
      "http://2130706433/",
      "http://[64:ff9b::7f00:1]/",
    ]) {
      await expect(
        resolveRenderUrl({
          raw: "https://example.com/go",
          allowPrivate: false,
          lookup: publicLookup,
          fetch: redirecting("https://example.com/go", to),
        }),
        to,
      ).rejects.toMatchObject({ code: "render:url_denied" })
    }
  })

  it("connects to the address it cleared instead of resolving again", async () => {
    const seen: Array<string | undefined> = []
    const recording = async (
      _url: string,
      init: { redirect: "manual"; signal?: AbortSignal; address?: string },
    ) => {
      seen.push(init.address)
      return okFetch()
    }
    await resolveRenderUrl({
      raw: "https://rechecked.example.com/",
      allowPrivate: false,
      lookup: async () => [{ address: PUBLIC_V4, family: 4 }],
      fetch: recording,
    })
    expect(seen).toEqual([PUBLIC_V4])
  })

  it("reaches a name the system resolver does not know, through its cleared address", async () => {
    const seen: Array<{ host: string | undefined; path: string | undefined }> = []
    const server = createServer((request, response) => {
      seen.push({ host: request.headers.host, path: request.url })
      response.writeHead(200, { "content-type": "text/html" })
      response.end("<html>landed</html>")
    })
    await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready))
    const { port } = server.address() as AddressInfo
    try {
      const resolved = await resolveRenderUrl({
        raw: `http://rechecked.invalid:${port}/landing`,
        allowPrivate: true,
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
      })
      expect(resolved.url).toBe(`http://rechecked.invalid:${port}/landing`)
      expect(resolved.hostPins).toEqual({ "rechecked.invalid": "127.0.0.1" })
      // `.invalid` never resolves: only the cleared address can have answered, and
      // the name still travels in Host, as it would for a real visitor.
      expect(seen).toEqual([{ host: `rechecked.invalid:${port}`, path: "/landing" }])
    } finally {
      await new Promise<void>(closed => server.close(() => closed()))
    }
  })

  it("follows a public redirect to a host that answers over IPv6", async () => {
    const resolved = await resolveRenderUrl({
      raw: "https://example.com/go",
      allowPrivate: false,
      lookup: async host =>
        host === "cdn.example.net"
          ? [{ address: "2606:4700::1111", family: 6 }]
          : [{ address: PUBLIC_V4, family: 4 }],
      fetch: redirecting("https://example.com/go", "https://cdn.example.net/landing"),
    })
    expect(resolved.url).toBe("https://cdn.example.net/landing")
    expect(resolved.hostPins).toEqual({ "example.com": PUBLIC_V4, "cdn.example.net": "2606:4700::1111" })
  })

  it("classifies the private ranges the plan names", () => {
    for (const address of ["127.0.0.1", "10.0.0.1", "172.31.255.255", "192.168.0.1", "169.254.1.1", "::1", "fe80::1", "fd12::1", "::ffff:127.0.0.1"]) {
      expect(isPrivateAddress(address), address).toBe(true)
    }
    for (const address of [PUBLIC_V4, "8.8.8.8", "172.32.0.1", "2606:4700::1111"]) {
      expect(isPrivateAddress(address), address).toBe(false)
    }
  })

  it("keeps the journal free of query strings and credentials", () => {
    expect(safeUrlForLog("https://example.com/path?token=abc#frag")).toBe("https://example.com/path")
  })
})

// ── Output ────────────────────────────────────────────────────────────────────

describe("page_render: the file it writes", () => {
  it("adds the format's extension", async () => {
    await page()
    const { call } = harness(writingEngine)
    expect((await call({ source: "page.html", format: "pdf", out: "report" })).structuredContent?.path).toBe(
      "report.pdf",
    )
    expect(await readFile(join(root, "report.pdf"))).toEqual(PDF)
  })

  it("keeps a matching extension", async () => {
    expect(resolveOutName("shot.PNG", "png")).toBe("shot.PNG")
    expect(resolveOutName("shot.txt", "png")).toBe("shot.txt.png")
  })

  it.each(["../shot", "sub/shot", "..", "."])("refuses the out name %s", async out => {
    await page()
    const { call } = harness(writingEngine)
    expect(code(await call({ source: "page.html", format: "png", out }))).toBe("render:path_denied")
  })

  it("refuses to replace an existing file without overwrite", async () => {
    await page()
    await writeFile(join(root, "shot.png"), "old")
    const { call } = harness(writingEngine)
    expect(code(await call({ source: "page.html", format: "png", out: "shot.png" }))).toBe("render:exists")
    expect(await readFile(join(root, "shot.png"), "utf8")).toBe("old")
    const replaced = await call({ source: "page.html", format: "png", out: "shot.png", overwrite: true })
    expect(code(replaced)).toBeUndefined()
    expect(await readFile(join(root, "shot.png"))).toEqual(pngOf(1280, 800))
  })

  it("reports the PNG's real size for a whole-page capture", async () => {
    await page()
    const { call, jobs } = harness(writingEngine)
    const result = await call({ source: "page.html", format: "png", out: "full", fullPage: true, width: 640 })
    expect(jobs[0]?.fullPage).toBe(true)
    expect(result.structuredContent).toMatchObject({ width: 640, height: 2000 })
  })

  it("passes the PDF options through", async () => {
    await page()
    const { call, jobs } = harness(writingEngine)
    await call({ source: "page.html", format: "pdf", out: "doc", landscape: true, printBackground: false })
    expect(jobs[0]).toMatchObject({ format: "pdf", landscape: true, printBackground: false })
  })

  it("prints backgrounds unless asked not to", async () => {
    await page()
    const { call, jobs } = harness(writingEngine)
    await call({ source: "page.html", format: "pdf", out: "doc" })
    expect(jobs[0]?.printBackground).toBe(true)
  })
})

// ── Engine lifecycle ──────────────────────────────────────────────────────────

// ── The page's own loads ──────────────────────────────────────────────────────

describe("page_render: what the page itself may reach", () => {
  const guardFor = (overrides: { allowPrivate?: boolean } = {}) =>
    pageRenderGuard({ root, allowPrivate: overrides.allowPrivate === true, lookup: publicLookup })

  it("lets the page load a file inside its working directory", async () => {
    await writeFile(join(root, "logo.png"), pngOf(1, 1))
    const guard = guardFor()
    await expect(guard({ url: `file://${join(root, "logo.png")}` })).resolves.toEqual({ allow: true })
  })

  it.each([
    ["a file outside the working directory", "/etc/hosts"],
    ["a credential folder", join(homedir(), ".ssh", "id_rsa")],
  ])("refuses %s", async (_label, target) => {
    const decision = await guardFor()({ url: `file://${target}` })
    expect(decision.allow).toBe(false)
    if (!decision.allow) expect(decision.reason).toMatch(/page_render|render:|outside/)
  })

  it("refuses a neighbour reached through ..", async () => {
    const outside = join(root, "..", `outside-${process.pid}.html`)
    await writeFile(outside, "<html>outside</html>")
    roots.push(outside)
    expect((await guardFor()({ url: `file://${outside}` })).allow).toBe(false)
  })

  it("refuses a file the caller's node scope hides", async () => {
    const hidden = await realpath(await page("hidden.html"))
    const guard = pageRenderGuard({
      root,
      allowPrivate: false,
      visible: abs => abs !== hidden,
      lookup: publicLookup,
    })
    expect((await guard({ url: `file://${hidden}` })).allow).toBe(false)
  })

  it.each([
    "http://127.0.0.1:8080/admin",
    "http://192.168.1.10/secret",
    "http://[::1]:9000/",
    "http://169.254.169.254/latest/meta-data/",
    "http://router.internal/",
    "http://nas.local/",
    "http://[::ffff:127.0.0.1]:8080/admin",
    "http://[::ffff:7f00:1]/",
    "http://[64:ff9b::7f00:1]/",
    "http://[2002:7f00:1::]/",
    "http://0.0.0.0:3000/",
    "http://100.64.0.1/",
    "http://2130706433/",
    "http://0x7f000001/",
  ])("refuses the private or local address %s", async url => {
    expect((await guardFor()({ url })).allow).toBe(false)
  })

  it("refuses a WebSocket, which the browser cannot suspend", async () => {
    expect((await guardFor()({ url: "ws://example.com/socket" })).allow).toBe(false)
    expect((await guardFor()({ url: "wss://example.com/socket" })).allow).toBe(false)
  })

  it("allows a public https resource", async () => {
    await expect(guardFor()({ url: "https://cdn.example.com/logo.png" })).resolves.toEqual({ allow: true })
  })

  it("allows what the page already carries", async () => {
    const guard = guardFor()
    for (const url of ["data:image/png;base64,AAAA", "blob:null/abc", "about:blank"]) {
      await expect(guard({ url }), url).resolves.toEqual({ allow: true })
    }
  })

  it("refuses a development-server address unless the operator allowed it", async () => {
    const allowed = pageRenderGuard({
      root,
      allowPrivate: true,
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    })
    await expect(allowed({ url: "http://localhost:5173/app.js" })).resolves.toEqual({ allow: true })
    await expect(guardFor({ allowPrivate: false })({ url: "http://localhost:5173/app.js" })).resolves.toMatchObject({
      allow: false,
    })
  })

  it("hands the guard to the engine and reports what it refused", async () => {
    await page()
    await writeFile(join(root, "local.css"), "body{}")
    const decisions: Array<{ url: string; allow: boolean }> = []
    const engine: RenderEngine = async job => {
      // What the browser does: ask, then load only what was allowed.
      for (const url of [`file://${join(root, "local.css")}`, "file:///etc/hosts", "http://127.0.0.1:9/"]) {
        const decision = await job.guard!({ url })
        decisions.push({ url, allow: decision.allow })
      }
      await writeFile(job.outputPath, pngOf(job.width, job.height))
      return { width: job.width, height: job.height, blocked: decisions.filter(d => !d.allow).length }
    }
    const { call } = harness(engine)
    const result = await call({ source: "page.html", format: "png", out: "shot" })
    expect(decisions).toEqual([
      { url: `file://${join(root, "local.css")}`, allow: true },
      { url: "file:///etc/hosts", allow: false },
      { url: "http://127.0.0.1:9/", allow: false },
    ])
    expect(result.structuredContent?.blocked).toBe(2)
  })
})

describe("page_render: the engine", () => {
  it("cleans the work directory when the render times out", async () => {
    await page()
    const workDirs: string[] = []
    let aborted = false
    const hangingEngine: RenderEngine = job =>
      new Promise((_, reject) => {
        job.signal.addEventListener("abort", () => {
          aborted = true
          reject(new RenderError("render:timeout", "stopped"))
        })
      })
    const { call } = harness(hangingEngine, {
      makeWorkDir: async () => {
        const dir = await mkdtemp(join(workRoot, "call-"))
        workDirs.push(dir)
        return dir
      },
    })
    const result = await call({ source: "page.html", format: "png", out: "shot", timeoutMs: 1000 })
    expect(code(result)).toBe("render:timeout")
    expect(aborted).toBe(true)
    expect(workDirs).toHaveLength(1)
    expect(existsSync(workDirs[0] as string)).toBe(false)
    expect(existsSync(join(root, "shot.png"))).toBe(false)
  })

  it("answers render:unavailable, not a crash, when there is no browser binary", async () => {
    await page()
    const engine = createChromeEngine({
      resolveBin: async () => {
        throw new Error("no browser here")
      },
    })
    const { call } = harness(engine)
    const result = await call({ source: "page.html", format: "png", out: "shot" })
    expect(code(result)).toBe("render:unavailable")
    expect(existsSync(join(root, "shot.png"))).toBe(false)
  })

  it("runs one render at a time for a session: the second waits, then runs", async () => {
    await page()
    const order: string[] = []
    let release = (): void => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const engine: RenderEngine = async job => {
      if (order.length === 0) {
        order.push("first")
        await gate
      } else {
        order.push("second")
      }
      await writeFile(job.outputPath, pngOf(job.width, job.height))
      return { width: job.width, height: job.height }
    }
    const { call } = harness(engine)
    const first = call({ source: "page.html", format: "png", out: "one" })
    await new Promise(resolve => setTimeout(resolve, 50))
    const second = call({ source: "page.html", format: "png", out: "two" })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(order).toEqual(["first"])
    release()
    const [a, b] = await Promise.all([first, second])
    expect(code(a)).toBeUndefined()
    expect(code(b)).toBeUndefined()
    expect(order).toEqual(["first", "second"])
  })

  it("answers render:busy when the session's slot does not free up", async () => {
    await page()
    const engine: RenderEngine = job =>
      new Promise((_, reject) => {
        job.signal.addEventListener("abort", () => reject(new RenderError("render:timeout", "stopped")))
      })
    const { call } = harness(engine, { queueWaitMs: 50 })
    const first = call({ source: "page.html", format: "png", out: "one", timeoutMs: 2000 })
    await new Promise(resolve => setTimeout(resolve, 20))
    const second = await call({ source: "page.html", format: "png", out: "two" })
    expect(code(second)).toBe("render:busy")
    expect(code(await first)).toBe("render:timeout")
  })

  it("caps a session at ten renders a minute", async () => {
    await page()
    let at = 1_000_000
    const { call } = harness(writingEngine, { now: () => at })
    for (let i = 0; i < RENDER_RATE_LIMIT; i++) {
      const result = await call({ source: "page.html", format: "png", out: `shot-${i}`, overwrite: true })
      expect(code(result)).toBeUndefined()
    }
    expect(code(await call({ source: "page.html", format: "png", out: "eleventh" }))).toBe("render:rate_limited")
    at += 61_000
    expect(code(await call({ source: "page.html", format: "png", out: "twelfth" }))).toBeUndefined()
  })

  it("refuses a page and accepts a URL when no session is calling", async () => {
    await page()
    const { call } = harness(writingEngine, { callerSessionId: undefined })
    expect(code(await call({ source: "page.html", format: "png", out: "shot" }))).toBe(
      "render:path_outside_workspace",
    )
    const url = await call({ source: "https://example.com/", format: "png", out: "web" })
    expect(code(url)).toBeUndefined()
    expect(url.structuredContent?.absolutePath).toBe(join(workRoot, "web.png"))
  })

  it("refuses a session the daemon has no working directory for", async () => {
    const { call } = harness(writingEngine, { sessions: { get: () => undefined } })
    expect(code(await call({ source: "page.html", format: "png", out: "shot" }))).toBe(
      "render:path_outside_workspace",
    )
  })

  it("refuses a rendered file over 20 MB, leaving the destination absent", async () => {
    await page()
    const bigEngine: RenderEngine = async job => {
      await writeFile(job.outputPath, Buffer.alloc(20 * 1024 * 1024 + 1))
      return { width: job.width, height: job.height }
    }
    const { call } = harness(bigEngine)
    expect(code(await call({ source: "page.html", format: "png", out: "huge" }))).toBe("render:too_large")
    expect(existsSync(join(root, "huge.png"))).toBe(false)
  })

  it("writes one journal line per render, naming no page content", async () => {
    await page()
    const lines: string[] = []
    const { call } = harness(writingEngine, { log: line => lines.push(line) })
    await call({ source: "page.html", format: "png", out: "shot" })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^\[page_render\] session=sess_test format=png source=page.html bytes=33 blocked=0 durationMs=\d+$/)
  })
})
