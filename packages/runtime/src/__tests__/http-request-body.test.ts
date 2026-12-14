/**
 * Direct tests for the request-body readers moved out of http-server.ts
 * into http-request-body.ts.
 */
import { describe, it, expect } from "vitest"
import { Readable } from "node:stream"
import type { IncomingMessage } from "node:http"

import { readBoundedJson, readJsonBody, readRawBody } from "../http/http-request-body.js"

function fakeReq(chunks: Array<string | Buffer>, headers: Record<string, string> = {}): IncomingMessage {
  const stream = Readable.from(chunks) as unknown as IncomingMessage
  ;(stream as { headers: Record<string, string> }).headers = headers
  return stream
}

describe("readJsonBody", () => {
  it("parses a JSON body split across chunks", async () => {
    expect(await readJsonBody(fakeReq(['{"a":', "1}"]))).toEqual({ a: 1 })
  })
  it("returns null for an empty or malformed body", async () => {
    expect(await readJsonBody(fakeReq([]))).toBeNull()
    expect(await readJsonBody(fakeReq(["not json"]))).toBeNull()
  })
})

describe("readBoundedJson", () => {
  it("parses a body under the limit", async () => {
    expect(await readBoundedJson(fakeReq(['{"ok":true}']), 1024)).toEqual({ ok: true })
  })
  it("returns null for an empty or malformed body", async () => {
    expect(await readBoundedJson(fakeReq([]), 1024)).toBeNull()
    expect(await readBoundedJson(fakeReq(["{"]), 1024)).toBeNull()
  })
  it("rejects a declared content-length above the limit", async () => {
    await expect(readBoundedJson(fakeReq(["{}"], { "content-length": "2048" }), 1024)).rejects.toThrow(
      "body_too_large",
    )
  })
  it("rejects a streamed body above the limit", async () => {
    await expect(readBoundedJson(fakeReq(["x".repeat(600), "y".repeat(600)]), 1024)).rejects.toThrow(
      "body_too_large",
    )
  })
})

describe("readRawBody", () => {
  it("returns the raw UTF-8 text", async () => {
    expect(await readRawBody(fakeReq(["héllo ", Buffer.from("world")]))).toEqual({ ok: true, raw: "héllo world" })
  })
  it("answers 413 past 1 MB", async () => {
    const big = Buffer.alloc(1_024 * 1_024 + 1, 0x61)
    expect(await readRawBody(fakeReq([big]))).toEqual({ ok: false, status: 413, error: "payload_too_large" })
  })
})
