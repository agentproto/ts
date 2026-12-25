import type { IncomingMessage } from "node:http"
import { describe, expect, it } from "vitest"

import { clientKindOf } from "../client-kind.js"

const req = (url: string, headers: Record<string, string> = {}): IncomingMessage => ({ url, headers }) as unknown as IncomingMessage

describe("clientKindOf: a declared label from a fixed set, never a value copied", () => {
  it.each([
    ["no browser header", "/sessions", {}, "program"],
    ["an Origin from another page", "/sessions", { origin: "http://localhost:5173" }, "local_page"],
    ["a same-origin read from a page the daemon serves", "/sessions", { "sec-fetch-site": "same-origin", referer: "http://127.0.0.1:1/apps/x/ui" }, "daemon_page"],
    ["a same-origin read from elsewhere on the daemon", "/sessions", { "sec-fetch-site": "same-origin", referer: "http://127.0.0.1:1/sessions/s/artifacts/k/raw" }, "local_page"],
    ["an embed token in the URL", "/sessions?et=abc", { origin: "null" }, "widget"],
  ] as const)("%s", (_n, url, headers, kind) => {
    expect(clientKindOf(req(url, { ...headers }))).toBe(kind)
  })
})
