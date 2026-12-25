/**
 * The standalone bridge (`STANDALONE_REST_BRIDGE_SCRIPT`) never tries an operator session on an app's own host
 * (`<label>.localhost`), even when the page was built with the operator mode on: it runs the REAL script in a `vm` with a
 * fake `location` and `fetch`. Every value is invented.
 */
import { runInNewContext } from "node:vm"

import { describe, expect, it } from "vitest"

import { injectStandaloneAppBridge } from "../ui-apps.js"

const TOKEN = "a".repeat(43)

function run(href: string): { fetched: string[]; replaced: number } {
  const html = injectStandaloneAppBridge("<!doctype html><html><head></head><body></body></html>", undefined, { operatorEnabled: true })
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]!)
  const bridge = scripts.find(s => s.includes("connectOperator"))!
  const url = new URL(href)
  const fetched: string[] = []
  let replaced = 0
  const windowObj: Record<string, unknown> = {}
  runInNewContext(bridge, {
    window: windowObj,
    location: { href: url.href, protocol: url.protocol, hostname: url.hostname, origin: url.origin, pathname: url.pathname, search: url.search, hash: url.hash },
    history: { state: null, replaceState: () => void replaced++ },
    fetch: (target: unknown) => { fetched.push(String(target)); return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ authenticated: true }) }) },
    URL, URLSearchParams, Promise, JSON, Error,
  })
  return { fetched, replaced }
}

describe("the standalone bridge and the operator session", () => {
  it("never calls operator-session on an app's own host, whatever the page was told", () => {
    for (const host of ["acme-notes.localhost:4711", "ACME-NOTES.LOCALHOST:4711", "x.y.localhost:1"]) {
      const { fetched } = run(`http://${host}/apps/%40acme%2Fnotes/ui#operator=${TOKEN}`)
      expect(fetched.filter(f => f.includes("operator-session")), host).toEqual([])
    }
  })

  it("still tries it on the usual loopback host, as before", () => {
    const { fetched } = run(`http://127.0.0.1:4711/apps/%40acme%2Fnotes/ui#operator=${TOKEN}`)
    expect(fetched.some(f => f.endsWith("/operator-session"))).toBe(true)
  })
})
