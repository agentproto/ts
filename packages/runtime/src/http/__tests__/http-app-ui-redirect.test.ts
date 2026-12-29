import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { IncomingMessage, ServerResponse } from "node:http"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { handleAppUiPage } from "../http-app-ui.js"
import type { AppRegistry } from "../../apps/registry.js"

let dir = ""
let uiPath = ""
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "app-ui-redirect-"))
  uiPath = join(dir, "index.html")
  await writeFile(uiPath, "<!doctype html><html><head></head><body>hi</body></html>")
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function open(url: string, headers: Record<string, string>) {
  const registry = { getApp: () => ({ appId: "demo", dir, name: "Demo", ui: { path: uiPath } }) } as unknown as AppRegistry
  const sent: { status?: number; headers?: Record<string, unknown> } = {}
  const res = {
    writeHead: (status: number, h: Record<string, unknown>) => { sent.status = status; sent.headers = h },
    setHeader: () => undefined,
    getHeader: () => undefined,
    end: () => undefined,
  } as unknown as ServerResponse
  await handleAppUiPage({ url, method: "GET", headers } as unknown as IncomingMessage, res, "demo", registry, [])
  return sent
}

describe("the app page without its closing slash", () => {
  it("sends a browser navigation to the slash form, keeping the query", async () => {
    const sent = await open("/apps/demo/ui?x=1", { "sec-fetch-dest": "document" })
    expect(sent.status).toBe(308)
    expect(sent.headers?.location).toBe("ui/?x=1")
  })

  it("leaves a plain fetch and the slash form alone", async () => {
    expect((await open("/apps/demo/ui", {})).status).not.toBe(308)
    expect((await open("/apps/demo/ui/", { "sec-fetch-dest": "document" })).status).not.toBe(308)
  })
})
