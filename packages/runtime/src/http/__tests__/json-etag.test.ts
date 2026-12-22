/**
 * `sendJsonWithEtag` — the shared conditional-GET + compression helper for
 * JSON read routes: strong ETag over the serialized body, 304 with no body
 * on a matching `if-none-match`, and br/gzip negotiation above 1 KB.
 */

import { describe, expect, it } from "vitest"
import { createServer, get as httpGet, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { brotliDecompressSync } from "node:zlib"

import { sendJsonWithEtag } from "../json-etag.js"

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

async function withServer(
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<void> | void,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(err => {
      res.writeHead(500, { "content-type": "text/plain" })
      res.end(String(err))
    })
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

/** Raw wire read: headers + undecoded body bytes (fetch would hide the encoding). */
function rawGet(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ headers: Record<string, unknown>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    httpGet({ host: "127.0.0.1", port, path, headers }, res => {
      const chunks: Buffer[] = []
      res.on("data", chunk => chunks.push(chunk as Buffer))
      res.on("end", () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }))
      res.on("error", reject)
    }).on("error", reject)
  })
}

describe("sendJsonWithEtag", () => {
  it("serves a strong ETag, 304s unchanged repeats with an empty body, and changes the ETag when the body changes", async () => {
    let body: unknown = { items: [1, 2], nested: { ok: true } }
    await withServer(
      async (req, res) => {
        await sendJsonWithEtag(req, res, body)
      },
      async base => {
        const first = await fetch(base)
        expect(first.status).toBe(200)
        const etag = first.headers.get("etag")
        expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/)
        expect(first.headers.get("content-type")).toBe("application/json")
        expect(await first.json()).toEqual(body)

        const second = await fetch(base, { headers: { "if-none-match": etag! } })
        expect(second.status).toBe(304)
        expect(second.headers.get("etag")).toBe(etag)
        expect(await second.text()).toBe("")

        body = { items: [1, 2, 3], nested: { ok: true } }
        const changed = await fetch(base, { headers: { "if-none-match": etag! } })
        expect(changed.status).toBe(200)
        expect(changed.headers.get("etag")).not.toBe(etag)
        expect(await changed.json()).toEqual(body)
      },
    )
  })

  it("preserves a pre-set Vary header on both 200 and 304 responses", async () => {
    await withServer(
      async (req, res) => {
        res.setHeader("vary", "Origin")
        await sendJsonWithEtag(req, res, { ok: true })
      },
      async base => {
        const first = await fetch(base)
        expect(first.status).toBe(200)
        expect(first.headers.get("vary")).toBe("Origin, accept-encoding")
        const etag = first.headers.get("etag")!
        await first.text()

        const cached = await fetch(base, { headers: { "if-none-match": etag } })
        expect(cached.status).toBe(304)
        expect(cached.headers.get("vary")).toBe("Origin, accept-encoding")
        await cached.text()
      },
    )
  })

  it("supports weak validators that validate semantic equivalents when the body changes", async () => {
    let ageMs = 1
    await withServer(
      async (req, res) => {
        await sendJsonWithEtag(
          req,
          res,
          { ageMs: ageMs++ },
          { etagBody: { ageMs: 0 }, weak: true },
        )
      },
      async base => {
        const first = await fetch(base)
        expect(first.status).toBe(200)
        const etag = first.headers.get("etag")
        expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/)
        await first.text()

        const cached = await fetch(base, { headers: { "if-none-match": etag! } })
        expect(cached.status).toBe(304)
        expect(cached.headers.get("etag")).toBe(etag)
        expect(await cached.text()).toBe("")
      },
    )
  })

  it("compresses a >1 KB body with br when accepted and leaves small bodies identity", async () => {
    const big = {
      items: Array.from({ length: 80 }, (_, i) => ({
        id: `device-${i}`,
        label: `A device with a moderately long name ${i}`,
      })),
    }
    await withServer(
      async (req, res) => {
        await sendJsonWithEtag(req, res, big)
      },
      async base => {
        const port = Number(new URL(base).port)
        const compressed = await rawGet(port, "/", { "accept-encoding": "br" })
        expect(compressed.headers["content-encoding"]).toBe("br")
        expect(String(compressed.headers.vary)).toMatch(/accept-encoding/i)
        expect(compressed.headers.etag).toMatch(/^"[A-Za-z0-9_-]+"$/)
        expect(JSON.parse(brotliDecompressSync(compressed.body).toString("utf8"))).toEqual(big)

        const plain = await rawGet(port, "/", { "accept-encoding": "identity" })
        expect(plain.headers["content-encoding"]).toBeUndefined()
        expect(plain.body.toString("utf8")).toBe(JSON.stringify(big))
        expect(plain.headers.etag).toBe(compressed.headers.etag)
      },
    )

    await withServer(
      async (req, res) => {
        await sendJsonWithEtag(req, res, { ok: true })
      },
      async base => {
        const port = Number(new URL(base).port)
        const small = await rawGet(port, "/", { "accept-encoding": "br" })
        expect(small.headers["content-encoding"]).toBeUndefined()
      },
    )
  })
})
