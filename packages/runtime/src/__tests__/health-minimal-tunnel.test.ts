/** `GET /health` gives only `status` and `version` to a request that is not proven local and presents no token. */

import { describe, expect, it } from "vitest"
import type { IncomingMessage, ServerResponse } from "node:http"

import { handleHealth } from "../http/routes/health.js"

function run(detailed: boolean | undefined): Record<string, unknown> {
  let body = ""
  const res = { writeHead: () => {}, end: (b: string) => { body = b } } as unknown as ServerResponse
  const meta = { workspace: "/some/workspace", registered: [], version: "1.2.3" }
  const ctx = { startedAt: Date.now(), instanceId: "i-1" }
  if (detailed === undefined) handleHealth({} as IncomingMessage, res, meta, ctx)
  else handleHealth({} as IncomingMessage, res, meta, ctx, detailed)
  return JSON.parse(body) as Record<string, unknown>
}

describe("GET /health detail", () => {
  it("returns only status and version when not detailed", () => {
    const body = run(false)
    expect(Object.keys(body).sort()).toEqual(["status", "version"])
    expect(body.version).toBe("1.2.3")
  })

  it("keeps the full detail for local or token-authenticated requests", () => {
    for (const body of [run(true), run(undefined)]) {
      expect(body.pid).toBe(process.pid)
      expect(body.workspace).toBe("/some/workspace")
      expect(body.instanceId).toBe("i-1")
      expect(typeof body.path === "string" || body.path === null).toBe(true)
    }
  })
})
