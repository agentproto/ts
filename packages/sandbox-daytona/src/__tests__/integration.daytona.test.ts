/**
 * Real Daytona boot + a real agentproto daemon + one real hermes/openrouter
 * turn. Mirrors `integration.box.test.ts`: a coding-agent step running INSIDE
 * a Daytona sandbox via the same `createSandboxAgentSessionHost` seam a
 * workflow would use, then pause -> connect -> daemon still healthy, then
 * teardown.
 *
 * Skips unless DAYTONA_API_KEY is set AND authenticates (preflight probe, an
 * auth check only, nothing billable). Run it with:
 *
 *   DAYTONA_API_KEY=... OPENROUTER_API_KEY=... \
 *     pnpm --filter @agentproto/sandbox-daytona test integration.daytona
 *
 * Optional: DAYTONA_TEST_IMAGE=<image with Node.js + npm> if the platform's
 * default image has none.
 */
import { describe, expect, it } from "vitest"
import { createSandboxAgentSessionHost } from "@agentproto/sandbox"
import { daytonaSandboxProvider } from "../provider.js"
import { probeDaytonaCredential } from "./daytona-credential-probe.js"

const credential = probeDaytonaCredential()
if (!credential.supported) {
  console.log(`[skip] daytona sandbox agent host (integration): ${credential.reason}`)
}

describe.skipIf(!process.env.DAYTONA_API_KEY || !credential.supported)(
  "daytona sandbox agent host (integration)",
  () => {
    const image = process.env.DAYTONA_TEST_IMAGE
    const spec = { provider: "daytona", config: image ? { image } : {} }

    it(
      "boots a sandbox and completes one hermes/openrouter turn",
      async () => {
        const host = await createSandboxAgentSessionHost({
          provider: daytonaSandboxProvider,
          spec,
          secrets: { slugs: ["OPENROUTER_API_KEY"] },
        })
        try {
          const sessionId = await host.spawn("hermes", {})
          await host.sendPromptAndWait(sessionId, "Reply with the single word OK. Nothing else.")
          if (host.readFinalMessage) {
            const message = await host.readFinalMessage(sessionId)
            expect(message.trim().toUpperCase()).toContain("OK")
          }
        } finally {
          await host.stop()
        }
      },
      300_000,
    )

    it(
      "pauses, reconnects with the daemon still healthy, then deletes",
      async () => {
        const booted = await daytonaSandboxProvider.boot(spec, { env: {} })
        try {
          await booted.pause!()
          const again = await daytonaSandboxProvider.connect!(booted.sandboxId, spec, { env: {} })
          const res = await fetch(again.mcpUrl.replace(/\/mcp$/, "/health"))
          expect(res.ok).toBe(true)
          const out = await again.exec!({ command: "echo hello" })
          expect(out).toMatchObject({ exitCode: 0 })
          expect(out.stdout.trim()).toBe("hello")
        } finally {
          await daytonaSandboxProvider.remove!(booted.sandboxId)
        }
      },
      300_000,
    )
  },
)
