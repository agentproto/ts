/**
 * REACH step 6: Signal is added by one line of `reach.routes`, with no change
 * to the runtime. The route below is plain configuration; the receiver is the
 * separate `@agentproto/reach-signal` package, reached over the `webhook`
 * kind the runtime already has.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { createSignalReachReceiver } from "@agentproto/reach-signal"
import { describe, expect, it } from "vitest"

import { createReachRoute, sendThroughRoute } from "../reach/index.js"

const secret = `whsec_${Buffer.from("signal-route-secret-0123456789ab").toString("base64")}`
const here = dirname(fileURLToPath(import.meta.url))
const srcRoot = join(here, "..")

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    if (name === "__tests__") return []
    return statSync(path).isDirectory() ? sources(path) : /\.ts$/.test(name) ? [path] : []
  })
}

describe("a new channel by configuration alone (Signal)", () => {
  it("delivers a tell through a route entry that is one line of config", async () => {
    const sent: unknown[] = []
    const receiver = createSignalReachReceiver({
      secret, apiUrl: "http://signal.invalid", account: "+33600000001", recipient: "+33600000002",
      fetchImpl: (async (_u: string, init: RequestInit) => {
        sent.push(JSON.parse(String(init.body)))
        return new Response("{}", { status: 201 })
      }) as unknown as typeof fetch,
    })
    // The host's own webhook adapter talks to the receiver in-process.
    const fetchImpl = (async (u: string, init: RequestInit) => receiver(new Request(u, init))) as unknown as typeof fetch
    const config = { reach: { routes: { owner: [{ id: "signal", kind: "webhook", url: "http://127.0.0.1:9000/reach", secret }] } } }

    const route = createReachRoute(config.reach.routes.owner, { fetchImpl })
    expect(route.skipped).toEqual([])
    expect(route.adapters.map(a => [a.id, a.kind])).toEqual([["signal", "webhook"]])

    const message = {
      summary: "Deploy done", intent: "tell" as const, to: "owner", urgency: "normal" as const,
      dedupeKey: "step6-1", source: { kind: "test" },
    }
    const receipts = await sendThroughRoute(route.adapters, message)
    expect(receipts.map(r => r.status)).toEqual(["delivered"])
    expect(sent).toHaveLength(1)
  })

  it("keeps vendor ids out of the runtime's routing and approval engine", () => {
    const offenders: string[] = []
    for (const dir of ["reach", "approvals"]) {
      for (const file of sources(join(srcRoot, dir))) {
        const text = readFileSync(file, "utf8")
        const rel = file.slice(srcRoot.length + 1)
        // The one place that may name a vendor: its own contribution module.
        if (rel === join("reach", "telegram-approval-surfaces.ts") || rel === join("reach", "telegram-adapter.ts")) continue
        if (/signal-cli|reach-signal|kind:\s*"signal"/i.test(text)) offenders.push(`${rel}: signal`)
        if (dir === "approvals" && /telegram/i.test(text)) offenders.push(`${rel}: telegram`)
      }
    }
    expect(offenders).toEqual([])
  })
})
