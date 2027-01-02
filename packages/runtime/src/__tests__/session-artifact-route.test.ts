/**
 * `/sessions/:id/artifacts*` HTTP surface — the durable session-artifact
 * store's REST projection (`session-artifacts.ts`): add, list, get, pin, and
 * the read-only raw-serve route a viewer (image/pdf/html/site) embeds.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { createServer, request as httpRequest } from "node:http"
import { runInNewContext } from "node:vm"
import { AddressInfo } from "node:net"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer } from "../http/http-server.js"
import { buildArtifactWrapper } from "../http/session-artifact-send.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import type { PtyFactory, PtyProcess } from "../sessions/sessions.js"
import { createRuntimeEvents } from "../events.js"
import { setDefaultSessionsBaseDir } from "../transcripts/transcript-writer.js"
import { setDefaultArtifactAllowedDirs } from "../sessions/artifacts.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

const fakePtyFactory: PtyFactory = (): PtyProcess => ({
  pid: 987_657_777,
  write: () => {},
  resize: () => {},
  kill: () => {},
  onData: () => {},
  onExit: () => {},
})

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
  return { start() {}, stop() {}, async fireNow() {} }
}

async function mcpServerFactory() {
  return (await createMcpServer({ specs: [], name: "main", version: "0" })).server
}

const TOKEN = "test-secret-token"

describe("/sessions/:id/artifacts*", () => {
  let tmp: string

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "session-artifact-route-"))
    setDefaultSessionsBaseDir(tmp)
  })

  afterEach(() => {
    setDefaultArtifactAllowedDirs(undefined)
    setDefaultSessionsBaseDir(undefined)
    rmSync(tmp, { recursive: true, force: true })
  })

  // Every artifact route that mutates or reads THROUGH the registry
  // (add/get/pin) requires a known session id — same posture the rest of
  // the `/sessions/:id/*` mutation surface takes (rename, pin, kill).
  // Spawn a cheap real PTY session so tests exercise the real existence
  // check rather than a session id nobody registered.
  async function startServer() {
    const port = await freePort()
    const registry = createSessionsRegistry({ persist: false, transcriptDir: tmp, spawnPty: fakePtyFactory })
    const desc = registry.spawnPty({ workspaceSlug: "default", cwd: process.cwd(), argv: ["bash"], cols: 80, rows: 24 })
    const http = await startHttpServer({
      port,
      token: TOKEN,
      auth: { mode: "none" },
      mcpServerFactory,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      sessions: registry,
      meta: { workspace: process.cwd(), registered: [] },
    })
    return {
      port,
      sessionId: desc.id,
      async stop() {
        registry.kill(desc.id)
        await http.stop()
      },
    }
  }

  it("adds an artifact via POST, lists it, and gets its bounded content back", async () => {
    const { port, sessionId, stop } = await startServer()
    try {
      const addRes = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({
          key: "report",
          name: "report.txt",
          mimeType: "text/plain",
          bytes: Buffer.from("hello artifact").toString("base64"),
        }),
      })
      expect(addRes.status).toBe(201)
      const added = (await addRes.json()) as { key: string; versions: Array<{ version: number }> }
      expect(added.key).toBe("report")
      expect(added.versions).toHaveLength(1)

      const listRes = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      expect(listRes.status).toBe(200)
      const { artifacts } = (await listRes.json()) as { artifacts: Array<{ key: string }> }
      expect(artifacts.map(a => a.key)).toEqual(["report"])

      const getRes = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts/report`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      expect(getRes.status).toBe(200)
      const got = (await getRes.json()) as { text?: string; truncated: boolean }
      expect(got.text).toBe("hello artifact")
      expect(got.truncated).toBe(false)
    } finally {
      await stop()
    }
  })

  it("pins and unpins via POST /pin", async () => {
    const { port, sessionId, stop } = await startServer()
    try {
      await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ key: "report", bytes: Buffer.from("x").toString("base64") }),
      })
      const pinRes = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts/report/pin`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ pinned: true }),
      })
      expect(pinRes.status).toBe(200)
      const pinned = (await pinRes.json()) as { pinned: boolean }
      expect(pinned.pinned).toBe(true)
    } finally {
      await stop()
    }
  })

  it("serves raw bytes with a strict CSP that blocks connect-src", async () => {
    const { port, sessionId, stop } = await startServer()
    try {
      await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({
          key: "page",
          kind: "html",
          mimeType: "text/html",
          bytes: Buffer.from("<h1>hi</h1>").toString("base64"),
        }),
      })
      const rawRes = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts/page/raw`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      expect(rawRes.status).toBe(200)
      expect(rawRes.headers.get("content-type")).toContain("text/html")
      expect(rawRes.headers.get("content-security-policy")).toContain("connect-src 'none'")
      expect(rawRes.headers.get("content-security-policy")).toContain("; sandbox allow-scripts")
      expect(rawRes.headers.get("content-security-policy")).not.toContain("allow-same-origin")
      expect(rawRes.headers.get("x-content-type-options")).toBe("nosniff")
      const text = await rawRes.text()
      expect(text).toBe("<h1>hi</h1>")
    } finally {
      await stop()
    }
  })

  it.each([
    ["application/pdf", "application/pdf", false],
    ["text/plain; charset=utf-8", "text/plain; charset=utf-8", true],
    ["application/pdf;,text/html", "application/octet-stream", true],
    ["application/pdf; a=b, text/html", "application/octet-stream", true],
  ])("declared type %j is served as %j (sandboxed: %s)", async (declared, served, sandboxed) => {
    const { port, sessionId, stop } = await startServer()
    try {
      const addRes = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ key: "doc", mimeType: declared, bytes: Buffer.from("x").toString("base64") }),
      })
      expect(addRes.status).toBe(201)
      const rawRes = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts/doc/raw`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      expect(rawRes.status).toBe(200)
      expect(rawRes.headers.get("content-type")).toBe(served)
      expect(rawRes.headers.get("content-security-policy")?.includes("; sandbox ")).toBe(sandboxed)
    } finally {
      await stop()
    }
  })

  /** `fetch` sets `sec-fetch-*` itself, so the headers of a browser load are sent with `node:http`. */
  const load = (url: string, headers: Record<string, string>): Promise<{ headers: Record<string, unknown>; text: string }> =>
    new Promise((resolve, reject) => {
      httpRequest(url, { headers }, (res) => {
        let text = ""
        res.setEncoding("utf8")
        res.on("data", (chunk: string) => (text += chunk))
        res.on("end", () => resolve({ headers: res.headers, text }))
      })
        .on("error", reject)
        .end()
    })

  it("wraps a document load whose address carries a credential", async () => {
    const { port, sessionId, stop } = await startServer()
    const markup = "<script>/* artifact */</script>"
    try {
      for (const [key, mimeType] of [["page", "text/html"], ["note", "text/plain"]]) {
        await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts`, {
          method: "POST",
          headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ key, mimeType, bytes: Buffer.from(markup).toString("base64") }),
        })
      }
      const raw = (key: string, query: string) => `http://127.0.0.1:${port}/sessions/${sessionId}/artifacts/${key}/raw${query}`
      const navigation = { accept: "text/html,*/*;q=0.8" }

      for (const headers of [navigation, { "sec-fetch-dest": "document" }, { "sec-fetch-dest": "iframe" }]) {
        for (const query of [`?token=${TOKEN}`, "?et=anything"]) {
          const res = await load(raw("page", query), { ...headers, authorization: `Bearer ${TOKEN}` })
          expect(res.headers["content-type"]).toBe("text/html; charset=utf-8")
          expect(res.headers["referrer-policy"]).toBe("no-referrer")
          expect(res.headers["cache-control"]).toBe("no-store")
          expect(res.headers["content-security-policy"]).toContain("; sandbox allow-scripts")
          expect(res.text).not.toContain(markup)
          expect(res.text).not.toContain(TOKEN)
        }
      }
      // A read by a script or an element, no credential in the address, or a type that runs nothing: the file itself.
      for (const [url, headers] of [
        [raw("page", `?token=${TOKEN}`), { accept: "*/*" }],
        [raw("page", `?token=${TOKEN}`), { accept: "text/html", "sec-fetch-dest": "empty" }],
        [raw("page", ""), { ...navigation, authorization: `Bearer ${TOKEN}` }],
        [raw("note", `?token=${TOKEN}`), navigation],
      ] as Array<[string, Record<string, string>]>) {
        const res = await load(url, headers)
        expect(res.text).toBe(markup)
        // Only an address with no credential is kept by the browser.
        expect(res.headers["cache-control"]).toBe(url.includes("token=") ? "no-store" : "public, max-age=31536000, immutable")
      }
    } finally {
      await stop()
    }
  })

  it.each(["image/svg+xml", "text/xml", "application/xml"])("wraps a %s document load like an HTML one", async (mimeType) => {
    const { port, sessionId, stop } = await startServer()
    const markup = `<svg xmlns="http://www.w3.org/2000/svg"><title>artifact</title></svg>`
    try {
      await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ key: "drawing", mimeType, bytes: Buffer.from(markup).toString("base64") }),
      })
      const url = `http://127.0.0.1:${port}/sessions/${sessionId}/artifacts/drawing/raw?token=${TOKEN}`
      const wrapped = await load(url, { "sec-fetch-dest": "document" })
      expect(wrapped.headers["content-type"]).toBe("text/html; charset=utf-8")
      expect(wrapped.text).not.toContain(markup)
      const read = await load(url, { accept: "image/*" })
      expect(read.headers["content-type"]).toBe(mimeType)
      expect(read.text).toBe(markup)
    } finally {
      await stop()
    }
  })

  it.each([
    ["text/html; charset=windows-1252", "latin1"],
    ["text/html; charset=utf-8", "utf8"],
    ["text/html", "utf8"],
    ["text/html; charset=no-such-encoding", "utf8"],
  ] as const)("wraps a %s document with its characters intact", async (mimeType, encoding) => {
    const { port, sessionId, stop } = await startServer()
    try {
      await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ key: "page", mimeType, bytes: Buffer.from("<p>café</p>", encoding).toString("base64") }),
      })
      const res = await load(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts/page/raw?token=${TOKEN}`, { "sec-fetch-dest": "document" })
      expect(res.text).toContain("café")
    } finally {
      await stop()
    }
  })

  it("takes the credential out of the address before it creates the frame", () => {
    const document = `<p></p><script>x("</scr" + "ipt>")</script>`
    const page = buildArtifactWrapper(document)
    const script = page.slice(page.lastIndexOf("<script>") + "<script>".length, page.lastIndexOf("</script>"))
    const data = page.match(/<script type="application\/json" id="doc">(.*?)<\/script>/s)![1]!
    const done: string[] = []
    const frame = { srcdoc: "", setAttribute: (name: string, value: string) => done.push(`${name}=${value}`) }
    const context = {
      URL,
      JSON,
      location: { href: "http://daemon/sessions/s/artifacts/k/raw?version=2&token=secret&et=other" },
      history: { replaceState: (_: unknown, __: string, url: string) => done.push(`address ${url}`) },
      document: { createElement: () => (done.push("frame"), frame), getElementById: () => ({ textContent: data }), body: { appendChild: () => {} } },
    }
    runInNewContext(script, context)
    expect(done.slice(0, 2)).toEqual(["address /sessions/s/artifacts/k/raw?version=2", "frame"])
    expect(done[2]).not.toContain("allow-same-origin")
    expect(frame.srcdoc).toBe(document)
    // The fragment stays in the address, unless it is itself a credential.
    for (const [fragment, kept] of [["#section-2", "#section-2"], ["#token=secret", ""], ["#a=1&et=secret", ""], ["#link=secret", ""]]) {
      done.length = 0
      context.location.href = `http://daemon/k/raw?token=secret${fragment}`
      runInNewContext(script, context)
      expect(done[0]).toBe(`address /k/raw${kept}`)
    }
    // When the address cannot be rewritten, nothing of the artifact is shown.
    done.length = 0
    context.history.replaceState = () => {
      throw new Error("refused")
    }
    expect(() => runInNewContext(script, context)).toThrow("refused")
    expect(done).toEqual([])
  })

  it("serves a site directory's index.html by default and a nested asset by subpath", async () => {
    setDefaultArtifactAllowedDirs([tmp])
    const { port, sessionId, stop } = await startServer()
    try {
      const srcDir = join(tmp, "_src-site")
      mkdirSync(join(srcDir, "assets"), { recursive: true })
      writeFileSync(join(srcDir, "index.html"), "<h1>site root</h1>")
      writeFileSync(join(srcDir, "assets", "app.css"), "body{color:red}")

      await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ key: "mysite", kind: "site", sourcePath: srcDir }),
      })

      const indexRes = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts/mysite/raw`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      expect(indexRes.status).toBe(200)
      expect(await indexRes.text()).toBe("<h1>site root</h1>")

      const cssRes = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts/mysite/raw/assets/app.css`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      expect(cssRes.status).toBe(200)
      expect(cssRes.headers.get("content-type")).toContain("text/css")
      expect(await cssRes.text()).toBe("body{color:red}")
    } finally {
      await stop()
    }
  })

  it("refuses a sourcePath outside the configured allow-list and serves one inside it", async () => {
    const allowedDir = join(tmp, "allowed")
    const siblingDir = join(tmp, "allowed-other")
    mkdirSync(allowedDir, { recursive: true })
    mkdirSync(siblingDir, { recursive: true })
    const insideFile = join(allowedDir, "inside.txt")
    const outsideFile = join(siblingDir, "secret.txt")
    writeFileSync(insideFile, "allowed content")
    writeFileSync(outsideFile, "secret content")
    symlinkSync(outsideFile, join(allowedDir, "escape.txt"))
    setDefaultArtifactAllowedDirs([allowedDir])

    const { port, sessionId, stop } = await startServer()
    try {
      const post = (sourcePath: string, key: string) =>
        fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts`, {
          method: "POST",
          headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ key, sourcePath }),
        })

      const refusedOutside = await post(outsideFile, "outside")
      expect(refusedOutside.status).toBe(400)
      expect(((await refusedOutside.json()) as { error: string }).error).toContain("allowed artifact source directories")

      const refusedSymlink = await post(join(allowedDir, "escape.txt"), "escape")
      expect(refusedSymlink.status).toBe(400)

      const accepted = await post(insideFile, "inside")
      expect(accepted.status).toBe(201)

      const rawRes = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts/inside/raw`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      expect(rawRes.status).toBe(200)
      expect(await rawRes.text()).toBe("allowed content")

      const listRes = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      const { artifacts } = (await listRes.json()) as { artifacts: Array<{ key: string }> }
      expect(artifacts.map(a => a.key)).toEqual(["inside"])
    } finally {
      await stop()
    }
  })

  it("refuses every sourcePath when no allowed directories are configured", async () => {
    const src = join(tmp, "src.txt")
    writeFileSync(src, "content")
    const { port, sessionId, stop } = await startServer()
    try {
      const res = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ key: "unconfigured", sourcePath: src }),
      })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toContain("sessions.artifactAllowedDirs")
    } finally {
      await stop()
    }
  })

  it("404s a site asset symlink that points outside the artifact store", async () => {
    setDefaultArtifactAllowedDirs([tmp])
    const { port, sessionId, stop } = await startServer()
    try {
      const outside = join(tmp, "outside-secret.txt")
      writeFileSync(outside, "secret")
      const srcDir = join(tmp, "_src-linked-site")
      mkdirSync(srcDir, { recursive: true })
      writeFileSync(join(srcDir, "index.html"), "<h1>ok</h1>")
      symlinkSync(outside, join(srcDir, "leak.txt"))

      const addRes = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ key: "linked-site", kind: "site", sourcePath: srcDir }),
      })
      expect(addRes.status).toBe(201)

      const indexRes = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts/linked-site/raw`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      expect(indexRes.status).toBe(200)

      const leakRes = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts/linked-site/raw/leak.txt`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      expect(leakRes.status).toBe(404)
    } finally {
      await stop()
    }
  })

  it("404s an unknown artifact key", async () => {
    const { port, sessionId, stop } = await startServer()
    try {
      const res = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts/nope`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      expect(res.status).toBe(404)
    } finally {
      await stop()
    }
  })

  it("401s without a valid token — same gate as the attachments route", async () => {
    const { port, sessionId, stop } = await startServer()
    try {
      const res = await fetch(`http://127.0.0.1:${port}/sessions/${sessionId}/artifacts`)
      expect(res.status).toBe(401)
    } finally {
      await stop()
    }
  })
})
