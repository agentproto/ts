import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { FrameSink } from "@agentproto/acp/tunnel"
import { generateIdentity, type DaemonIdentity } from "@agentproto/secrets/identity"
import {
  createPairingRegistry,
  RendezvousDialTimeoutError,
  type PairingChannelHandle,
  type PairingHostRegistry,
} from "../index.js"

class OpenSink implements FrameSink {
  isOpen = true
  private closeHandlers = new Set<(reason?: string) => void>()
  send(): void {}
  close(reason?: string): void {
    if (!this.isOpen) return
    this.isOpen = false
    for (const handler of [...this.closeHandlers]) handler(reason)
  }
  onFrame(): () => void {
    return () => {}
  }
  onClose(handler: (reason?: string) => void): () => void {
    this.closeHandlers.add(handler)
    return () => this.closeHandlers.delete(handler)
  }
}

describe("pairing dial diagnostics", () => {
  const registries: PairingHostRegistry[] = []
  afterEach(async () => {
    for (const registry of registries.splice(0)) await registry.shutdown().catch(() => {})
  })

  it("logs a non-empty AggregateError message, a distinct timeout, and recovery after a failure streak", async () => {
    const identity: DaemonIdentity = await generateIdentity()
    const logs: string[] = []
    let dials = 0
    const aggregate = new AggregateError(
      [
        Object.assign(new Error("connect ECONNREFUSED ::1:4321"), {
          code: "ECONNREFUSED",
          syscall: "connect",
          address: "::1",
          port: 4321,
        }),
        Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4321"), {
          code: "ECONNREFUSED",
          syscall: "connect",
          address: "127.0.0.1",
          port: 4321,
        }),
      ],
      "",
    )
    const registry = createPairingRegistry({
      loadIdentity: async () => identity,
      pairingsPath: join(mkdtempSync(join(tmpdir(), "pair-diag-")), "pairings.json"),
      defaultRendezvousUrl: "ws://broker.invalid/v1",
      dial: async () => {
        dials++
        if (dials === 1) throw aggregate
        if (dials === 2) throw new RendezvousDialTimeoutError(50)
        return new OpenSink()
      },
      serve: (): PairingChannelHandle => ({ close: async () => {} }),
      log: line => logs.push(line),
      handshakeTimeoutMs: 60_000,
      reconnectMinMs: 5,
      reconnectMaxMs: 10,
    })
    registries.push(registry)

    await registry.createOffer({ ttlMs: 60_000 })
    await vi.waitFor(() => {
      expect(logs.some(line => line.includes("succeeded after 2 failure(s)"))).toBe(true)
    })
    const failed = logs.find(line => line.includes("] dial offer:") && line.includes(" failed:"))
    expect(failed).toContain("AggregateError")
    expect(failed).toContain("ECONNREFUSED")
    expect(failed).toContain("127.0.0.1:4321")
    expect(logs.some(line => line.includes("] dial offer:") && line.includes(" timeout:"))).toBe(true)
    expect(logs.some(line => line.includes("succeeded after 2 failure(s)"))).toBe(true)
    expect(registry.memoryStats?.()["parked"]).toBe(1)
  })
})
