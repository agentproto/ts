/**
 * `remote_enable` over a URL that is not answering yet: `pending` until the
 * provider reports, and nothing left enabled when it gives up.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { ProviderStartOptions } from "../remote-providers/types.js"

const provider = vi.hoisted(() => ({
  report: undefined as ProviderStartOptions["onHealth"],
  stopped: 0,
}))

vi.mock("../remote-providers/quick.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../remote-providers/quick.js")>()),
  quickTunnelProvider: () => ({
    id: "quick",
    async start(opts: ProviderStartOptions) {
      provider.report = opts.onHealth
      return { publicUrl: "https://slow.trycloudflare.com", pid: 987_654_242, unanswered: true }
    },
    async stop() {
      provider.stopped++
    },
  }),
}))

import { RemoteController } from "../remote-controller.js"

describe("RemoteController with a URL not answering yet", () => {
  let dir: string
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  async function enable() {
    dir = await mkdtemp(join(tmpdir(), "agentproto-remote-pending-"))
    const controller = new RemoteController({ workspace: dir, port: 18790 })
    const result = await controller.enable({})
    const report = (state: "active" | "error", reason?: string) =>
      provider.report!({ state, checkedAt: new Date().toISOString(), ...(reason ? { reason } : {}) })
    return { controller, result, report }
  }

  it("says pending, then drops it once the URL answers", async () => {
    const { controller, result, report } = await enable()
    expect(result.warning).toContain("not answering yet")
    expect(controller.status()).toMatchObject({ enabled: true, pending: true })

    report("active")

    expect(controller.status()).not.toHaveProperty("pending")
    await controller.disable()
  })

  it("is no longer enabled when the provider gives up", async () => {
    const { controller, report } = await enable()

    report("error", "never answered publicly")

    await vi.waitFor(() =>
      expect(controller.status()).toEqual({ enabled: false, lastError: "never answered publicly" }),
    )
    expect(controller.readAuth().mode).toBe("none")
  })
})
