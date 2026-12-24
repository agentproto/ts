/**
 * A held request and its `session:permission-request` event carry the tool's own name next to the title the harness displays.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionEventBus, type SessionEvent, type SessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import { createRuntimeEvents, type RuntimeEvent } from "../events.js"
import { bridgeSessionEvents } from "../sessions/runtime-event-bridge.js"
import { parkHeld } from "./helpers/held-permission.js"

let tmp: string
let bus: SessionEventBus
let registry: SessionsRegistry
const seen: SessionEvent[] = []

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "pending-name-"))
  bus = createSessionEventBus()
  seen.length = 0
  bus.on("session:permission-request", ev => seen.push(ev))
  registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
})
afterEach(() => {
  registry.shutdown()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe("the name of the tool on a held request", () => {
  it("the pending request and the event carry `resolvedToolName`, and `toolName` stays the title", async () => {
    const held = await parkHeld(registry, { cwd: tmp, toolName: "Write new.txt", promptExtra: { resolvedToolName: "Write" } })
    expect(held.pending).toMatchObject({ toolName: "Write new.txt", resolvedToolName: "Write" })
    expect(registry.listPendingPermissions({ sessionId: held.sessionId })[0]).toMatchObject({ toolName: "Write new.txt", resolvedToolName: "Write" })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ type: "session:permission-request", toolName: "Write new.txt", resolvedToolName: "Write" })
  })

  it("a name that was not established leaves no `resolvedToolName` key", async () => {
    const held = await parkHeld(registry, { cwd: tmp, toolName: "Write new.txt", promptExtra: { resolvedToolName: undefined } })
    expect("resolvedToolName" in held.pending).toBe(false)
    expect("resolvedToolName" in seen[0]!).toBe(false)
  })

  it("the runtime event keeps it too", async () => {
    const runtime = createRuntimeEvents()
    const got: RuntimeEvent[] = []
    runtime.onAny(ev => { if (ev.type === "permission.requested") got.push(ev) })
    const stop = bridgeSessionEvents(bus, runtime)
    await parkHeld(registry, { cwd: tmp, toolName: "rm -f zz", promptExtra: { resolvedToolName: "Bash" } })
    stop()
    expect(got).toMatchObject([{ toolName: "rm -f zz", resolvedToolName: "Bash" }])
  })
})
