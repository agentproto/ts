/**
 * Opt-in Gaara integration test: SKIPPED unless `GAARA_API_KEY` is set. Runs
 * against the real service, costs running time, and always deletes the box it
 * boots.
 *
 * Run manually: pnpm --filter @agentproto/sandbox-gaara test:integration
 */

import { describe, expect, it } from "vitest"
import type { SandboxSpec } from "@agentproto/sandbox"
import { gaaraSandboxProvider } from "./provider.js"

const describeIntegration = process.env.GAARA_API_KEY === undefined ? describe.skip : describe

describeIntegration("gaara integration (live account)", () => {
  const spec = { provider: "gaara", config: { timeoutSeconds: 900 } } as unknown as SandboxSpec

  it("boots, execs, round-trips a file, pauses, reconnects and deletes", async () => {
    const booted = await gaaraSandboxProvider.boot(spec, { env: {}, log: line => console.log(new Date().toISOString(), line) })
    try {
      const health = `${booted.mcpUrl.replace(/\/mcp$/, "")}/health`
      expect((await fetch(health)).ok).toBe(true)

      const echo = await booted.exec?.({ command: "echo gaara-integration", timeoutMs: 20_000 })
      expect(echo).toMatchObject({ exitCode: 0, stdout: "gaara-integration\n" })
      const slow = await booted.exec?.({ command: "sleep 35; echo late", timeoutMs: 60_000 })
      expect(slow).toMatchObject({ exitCode: 0, stdout: "late\n" })

      const binary = new Uint8Array(900_000)
      binary.set([0, 255, 128, 10], 899_000)
      await booted.writeFile?.("/workspace/integration.bin", binary)
      const back = await booted.readFile?.("/workspace/integration.bin")
      expect(Buffer.from(binary).equals(Buffer.from(back ?? []))).toBe(true)

      await booted.pause?.()
      expect(await gaaraSandboxProvider.probe?.(booted.sandboxId)).toMatchObject({ state: "paused" })
      const again = await gaaraSandboxProvider.connect?.(booted.sandboxId, spec, { env: {} })
      expect(again?.token).toBe(booted.token)
      expect((await fetch(health)).ok).toBe(true)
    } finally {
      await booted.stop()
    }
    expect(await gaaraSandboxProvider.probe?.(booted.sandboxId)).toMatchObject({ alive: false })
  }, 900_000)
})
