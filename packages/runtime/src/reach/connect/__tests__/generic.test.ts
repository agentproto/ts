/**
 * A fake connection kind completes the whole flow through the generic
 * orchestrator, and provider-specific dispatch stays confined to the
 * descriptor registration file (`adapters.ts`).
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import type { ConnectDescriptor, ConnectUpdate } from "@agentproto/reach"
import { CONNECT_CONTRACT_VERSION } from "@agentproto/reach"

import { createDefaultReachConnectDescriptors } from "../adapters.js"
import { createReachConnectOrchestrator } from "../orchestrator.js"
import { createFileReachConnectionStore } from "../store.js"
import type { ReachSecretStore } from "../secrets.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs.length = 0
})

function memorySecrets(): ReachSecretStore {
  const values = new Map<string, string>()
  const key = (backend: string, ref: { service: string; account: string }) =>
    `${backend}\u0000${ref.service}:${ref.account}`
  return {
    async backend() {
      return { id: "fake-keychain", label: "Fake Keychain", osEncrypted: true }
    },
    async write(ref, value, opts) {
      values.set(key(opts.backendId, ref), value)
    },
    async read(ref, opts = {}) {
      const value = values.get(key(opts.backendId ?? "fake-keychain", ref))
      return value !== undefined ? { ok: true, value } : { ok: false, error: "secret_unreadable" }
    },
    async delete(ref, backendId) {
      values.delete(key(backendId, ref))
    },
  }
}

describe("generic connect flow", () => {
  it("completes connect, pairing and test card with a non-Telegram kind", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reach-generic-"))
    dirs.push(dir)
    const queue: ConnectUpdate[] = []
    const sent: Array<{ chatId: string; testId: string }> = []
    const acks: string[] = []
    const descriptor: ConnectDescriptor = {
      contract: CONNECT_CONTRACT_VERSION,
      kind: "generic-messenger",
      proofPrompt: "generic credential",
      async verify() {
        return { ok: true, identity: { botId: "g-1", username: "generic_bot" } }
      },
      binding: { eligibleMessage: event => event.kind === "message" && event.chatType === "private" },
      async poll(request) {
        if (queue.length === 0) await new Promise(resolve => setTimeout(resolve, 5))
        const updates = queue.splice(0)
        return { ok: true, updates, ...(request.cursor === undefined ? { cursor: "0" } : {}) }
      },
      testCard: {
        async send(request) {
          sent.push({ chatId: request.chatId, testId: request.testId })
          return { ok: true, messageId: "m1" }
        },
        parseCallback(data) {
          const m = /^generic:([0-9a-f]{8,}):(.+)$/.exec(data)
          return m ? { testId: m[1]!, answer: m[2]! } : undefined
        },
        async acknowledge(request) {
          acks.push(request.text)
        },
      },
    }
    const orchestrator = createReachConnectOrchestrator({
      descriptors: new Map([[descriptor.kind, descriptor]]),
      store: createFileReachConnectionStore({ dir }),
      secrets: memorySecrets(),
      pollTimeoutMs: 20,
      pollRetryDelaysMs: [5],
    })
    await orchestrator.start()
    const started = await orchestrator.connect({ kind: "generic-messenger", proof: "generic-secret" })
    if (!started.ok) throw new Error("connect failed")
    expect(started.connect.kind).toBe("generic-messenger")
    const code = started.connect.pairingCode

    queue.push({
      updateId: "100",
      nextCursor: "101",
      event: { kind: "message", chatId: "c1", chatType: "private", senderId: "u1", text: code },
    })
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      const p = await orchestrator.getProgress(started.connect.id)
      if (p?.status === "paired") break
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect((await orchestrator.getProgress(started.connect.id))?.status).toBe("paired")
    expect(sent).toHaveLength(1)
    const testId = sent[0]!.testId
    queue.push({
      updateId: "101",
      nextCursor: "102",
      event: {
        kind: "callback",
        callbackId: "cb",
        chatId: "c1",
        chatType: "private",
        senderId: "u1",
        messageId: "m1",
        data: `generic:${testId}:yes`,
      },
    })
    while (Date.now() < deadline) {
      const p = await orchestrator.getProgress(started.connect.id)
      if (p?.status === "completed") break
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    const final = await orchestrator.getProgress(started.connect.id)
    expect(final?.status).toBe("completed")
    expect(final?.test).toMatchObject({ state: "answered", answer: "yes" })
    expect(acks.at(-1)).toBe("Test recorded.")
    await orchestrator.stop()
  })

  it("registers Telegram only in the composition file", () => {
    const descriptors = createDefaultReachConnectDescriptors()
    expect(descriptors.get("telegram")?.kind).toBe("telegram")
    const here = fileURLToPath(new URL("..", import.meta.url))
    const source = (path: string): string => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8")
    expect(source("../orchestrator.ts")).not.toMatch(/telegram/i)
    expect(source("../../../http/routes/reach.ts")).not.toMatch(/telegram/i)
    expect(source("../store.ts")).not.toMatch(/telegram/i)
    expect(source("../secrets.ts")).not.toMatch(/telegram/i)
    expect(source("../adapters.ts")).toMatch(/telegram/i)
    expect(here.length).toBeGreaterThan(0)
  })
})
