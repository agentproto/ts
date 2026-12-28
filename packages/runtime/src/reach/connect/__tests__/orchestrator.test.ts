import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type {
  ConnectDescriptor,
  ConnectPollRequest,
  ConnectPollResult,
  ConnectUpdate,
} from "@agentproto/reach"
import { CONNECT_CONTRACT_VERSION } from "@agentproto/reach"

import {
  createReachConnectOrchestrator,
  type ReachConnectOrchestrator,
  type ReachConnectOrchestratorOptions,
} from "../orchestrator.js"
import type { ReachSecretRef, ReachSecretStore } from "../secrets.js"
import {
  createFileReachConnectionStore,
  type ReachConnectionRecord,
  type ReachConnectionStore,
  type ReachStagingEntry,
} from "../store.js"

interface FakeProvider {
  descriptor: ConnectDescriptor
  queue: ConnectUpdate[]
  pollCalls: ConnectPollRequest[]
  cards: Array<{ chatId: string; testId: string }>
  acks: Array<{ callbackId: string; text: string }>
  sendCardFailure?: { error: "send_failed"; retryable?: boolean }
  pollFailure?: { error: "poll_conflict" | "network_error" | "proof_refused"; retryable?: boolean }
  verifyFailure?: { error: "proof_refused" | "network_error" | "webhook_active"; retryable?: boolean }
}

function fakeProvider(kind = "fake"): FakeProvider {
  const provider: FakeProvider = {
    queue: [],
    pollCalls: [],
    cards: [],
    acks: [],
    descriptor: {} as ConnectDescriptor,
  }
  const descriptor: ConnectDescriptor = {
    contract: CONNECT_CONTRACT_VERSION,
    kind,
    proofPrompt: "fake credential",
    async verify() {
      if (provider.verifyFailure) return { ok: false, ...provider.verifyFailure }
      return { ok: true, identity: { botId: "bot-1", username: "fake_bot", name: "Fake Bot" } }
    },
    binding: {
      eligibleMessage: event => event.kind === "message" && event.chatType === "private",
    },
    async poll(request): Promise<ConnectPollResult> {
      provider.pollCalls.push(request)
      if (provider.pollFailure) return { ok: false, ...provider.pollFailure }
      const updates = provider.queue.splice(0)
      if (updates.length === 0) {
        await new Promise<void>(resolve => {
          if (request.signal?.aborted) return resolve()
          const onAbort = () => {
            clearTimeout(timer)
            resolve()
          }
          const timer = setTimeout(() => {
            request.signal?.removeEventListener("abort", onAbort)
            resolve()
          }, 10)
          timer.unref?.()
          request.signal?.addEventListener("abort", onAbort, { once: true })
        })
      }
      return {
        ok: true,
        updates,
        ...(request.cursor === undefined ? { cursor: "1" } : {}),
      }
    },
    testCard: {
      async send(request) {
        if (provider.sendCardFailure) return { ok: false, ...provider.sendCardFailure }
        provider.cards.push({ chatId: request.chatId, testId: request.testId })
        return { ok: true, messageId: String(100 + provider.cards.length) }
      },
      parseCallback(data) {
        const m = /^fake:test:([0-9a-f]{8,64}):(confirm|dismiss)$/.exec(data)
        return m ? { testId: m[1]!, answer: m[2]! } : undefined
      },
      async acknowledge(request) {
        provider.acks.push({ callbackId: request.callbackId, text: request.text })
      },
    },
  }
  provider.descriptor = descriptor
  return provider
}

interface FakeSecrets extends ReachSecretStore {
  values: Map<string, string>
  deleted: ReachSecretRef[]
  failWrite: boolean
  failRead: boolean
  backendId: string
}

function fakeSecrets(): FakeSecrets {
  const values = new Map<string, string>()
  const deleted: ReachSecretRef[] = []
  const store: FakeSecrets = {
    values,
    deleted,
    failWrite: false,
    failRead: false,
    backendId: "fake-keychain",
    async backend() {
      return {
        id: store.backendId,
        label: store.backendId === "linux-file" ? "0600 file (no OS-level encryption)" : "Fake Keychain",
        osEncrypted: store.backendId !== "linux-file" && store.backendId !== "unsupported",
      }
    },
    async write(ref, value) {
      if (store.failWrite) throw new Error("write failed")
      values.set(`${ref.service}:${ref.account}`, value)
    },
    async read(ref) {
      if (store.backendId === "unsupported") return { ok: false, error: "storage_unsupported" }
      if (store.failRead) return { ok: false, error: "secret_unreadable" }
      const value = values.get(`${ref.service}:${ref.account}`)
      return typeof value === "string" && value !== "" ? { ok: true, value } : { ok: false, error: "secret_unreadable" }
    },
    async delete(ref) {
      deleted.push(ref)
      values.delete(`${ref.service}:${ref.account}`)
    },
  }
  return store
}

interface Harness {
  orchestrator: ReachConnectOrchestrator
  provider: FakeProvider
  secrets: FakeSecrets
  store: ReachConnectionStore
  dir: string
  clock: { t: number }
  logs: unknown[]
}

function makeHarness(over: Partial<ReachConnectOrchestratorOptions> & { generation?: string } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), "reach-connect-test-"))
  const provider = fakeProvider()
  const secrets = (over.secrets as FakeSecrets | undefined) ?? fakeSecrets()
  const store = over.store ?? createFileReachConnectionStore({ dir })
  const clock = { t: 1_700_000_000_000 }
  const logs: unknown[] = []
  const orchestrator = createReachConnectOrchestrator({
    descriptors: new Map([[provider.descriptor.kind, provider.descriptor]]),
    store,
    secrets,
    now: () => clock.t,
    verifyRetryDelaysMs: [1],
    pollRetryDelaysMs: [5, 10],
    sendRetryDelaysMs: [1],
    pollTimeoutMs: 25,
    onError: err => {
      logs.push(err)
    },
    ...over,
  })
  return { orchestrator, provider, secrets, store, dir, clock, logs }
}

async function until(cond: () => boolean | Promise<boolean>, label = "condition"): Promise<void> {
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    if (await cond()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function messageUpdate(updateId: number, senderId: string, text: string, chatType: "private" | "group" = "private"): ConnectUpdate {
  return {
    updateId: String(updateId),
    nextCursor: String(updateId + 1),
    event: {
      kind: "message",
      chatId: senderId,
      chatType,
      senderId,
      text,
      sentAt: new Date(1_700_000_000_000).toISOString(),
    },
  }
}

function callbackUpdate(updateId: number, senderId: string, testId: string, answer = "confirm", chatId = senderId): ConnectUpdate {
  return {
    updateId: String(updateId),
    nextCursor: String(updateId + 1),
    event: {
      kind: "callback",
      callbackId: `cb-${updateId}`,
      chatId,
      chatType: "private",
      senderId,
      data: `fake:test:${testId}:${answer}`,
    },
  }
}

let harnesses: Harness[] = []

function track(h: Harness): Harness {
  harnesses.push(h)
  return h
}

afterEach(() => {
  for (const h of harnesses) {
    h.orchestrator.stop()
    rmSync(h.dir, { recursive: true, force: true })
  }
  harnesses = []
})

describe("reach connect orchestrator", () => {
  it("pairs the first sender of the valid private code, saves the secret and connection, then records one test answer", async () => {
    const h = track(makeHarness())
    await h.orchestrator.start()
    const started = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    if (!started.ok) throw new Error("connect failed")
    expect(started.connect.pairingCode).toMatch(/^\d{6}$/)
    expect(started.connect.id).toContain(".")
    expect(started.connect.bot).toEqual({ id: "bot-1", username: "fake_bot", name: "Fake Bot" })
    expect(started.connect.storage).toEqual({ id: "fake-keychain", label: "Fake Keychain", osEncrypted: true })
    // The token is not in metadata.
    const progressBefore = await h.orchestrator.getProgress(started.connect.id)
    expect(JSON.stringify(progressBefore)).not.toContain(started.connect.pairingCode)
    expect(JSON.stringify(progressBefore)).not.toContain("secret-proof")

    const code = started.connect.pairingCode
    h.provider.queue.push({
      updateId: "9",
      nextCursor: "10",
      event: {
        kind: "message",
        chatId: "old",
        chatType: "private",
        senderId: "old",
        text: code,
        sentAt: new Date(1_699_999_000_000).toISOString(),
      },
    })
    h.provider.queue.push(messageUpdate(10, "s1", "000000"))
    h.provider.queue.push(messageUpdate(11, "s2", code, "group")) // group messages never pair
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.pairing?.attemptsUsed === 1)
    expect(h.provider.cards).toHaveLength(0)

    h.provider.queue.push(messageUpdate(12, "s2", code))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "paired")
    expect(h.provider.cards).toHaveLength(1)
    expect(h.provider.cards[0]?.chatId).toBe("s2")
    expect(h.secrets.values.size).toBe(1)
    expect([...h.secrets.values.values()]).toEqual(["secret-proof"])
    const files = join(h.dir, "connections.json")
    expect(statSync(h.dir).mode & 0o777).toBe(0o700)
    expect(statSync(files).mode & 0o777).toBe(0o600)
    const saved = JSON.parse(readFileSync(files, "utf8")) as { connections: ReachConnectionRecord[] }
    expect(saved.connections).toHaveLength(1)
    expect(saved.connections[0]?.chatId).toBe("s2")
    expect(saved.connections[0]?.senderId).toBe("s2")
    expect(saved.connections[0]?.botId).toBe("bot-1")
    expect(JSON.stringify(saved)).not.toContain("secret-proof")
    expect(JSON.stringify(saved)).not.toContain(code)

    const testId = h.provider.cards[0]!.testId
    const progressPaired = await h.orchestrator.getProgress(started.connect.id)
    expect(progressPaired?.test?.state).toBe("waiting")
    h.provider.queue.push(callbackUpdate(13, "s2", testId))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "completed")
    const final = await h.orchestrator.getProgress(started.connect.id)
    expect(final?.test).toMatchObject({ state: "answered", answer: "confirm" })
    expect(final?.connectionId).toBe(saved.connections[0]?.id)
    expect(h.provider.acks.at(-1)?.text).toBe("Test recorded.")
    const listed = await h.orchestrator.listConnections()
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      kind: "fake",
      state: "active",
      storage: { id: "fake-keychain", label: "Fake Keychain", osEncrypted: true },
      lastTest: { status: "completed", answer: "confirm" },
    })
  })

  it("counts wrong eligible codes globally across senders and locks on the fifth, leaving no connection", async () => {
    const h = track(makeHarness())
    await h.orchestrator.start()
    const started = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    if (!started.ok) throw new Error("connect failed")
    const wrong = started.connect.pairingCode === "111111" ? "222222" : "111111"
    h.provider.queue.push(messageUpdate(1, "a", wrong))
    h.provider.queue.push(messageUpdate(2, "b", wrong))
    h.provider.queue.push(messageUpdate(3, "c", wrong))
    h.provider.queue.push(messageUpdate(4, "d", wrong))
    h.provider.queue.push(messageUpdate(5, "e", "hello")) // not a code: does not count
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.pairing?.attemptsUsed === 4)
    h.provider.queue.push(messageUpdate(6, "f", wrong))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "failed")
    const final = await h.orchestrator.getProgress(started.connect.id)
    expect(final?.error).toBe("bind_locked")
    expect(h.secrets.values.size).toBe(0)
    expect(await h.store.loadConnections()).toEqual([])
    const again = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    expect(again.ok).toBe(true) // the pending reservation was released
    h.orchestrator.stop()
  })

  it("expires a pending pairing after ten minutes and erases its code", async () => {
    const h = track(makeHarness())
    await h.orchestrator.start()
    const started = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    if (!started.ok) throw new Error("connect failed")
    h.clock.t += 10 * 60_000
    const expired = await h.orchestrator.getProgress(started.connect.id)
    expect(expired?.status).toBe("failed")
    expect(expired?.error).toBe("expired")
    expect(JSON.stringify(expired)).not.toContain(started.connect.pairingCode)
    expect(await h.store.loadConnections()).toEqual([])
    expect(h.secrets.values.size).toBe(0)
  })

  it("accepts one answer, ignores duplicate updates and rejects a replayed callback", async () => {
    const h = track(makeHarness())
    await h.orchestrator.start()
    const started = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    if (!started.ok) throw new Error("connect failed")
    h.provider.queue.push(messageUpdate(1, "s", started.connect.pairingCode))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "paired")
    const testId = h.provider.cards[0]!.testId
    const cb = callbackUpdate(2, "s", testId, "confirm")
    h.provider.queue.push(cb, cb, callbackUpdate(3, "s", testId, "dismiss"))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "completed")
    await until(async () => h.provider.acks.length >= 2)
    const final = await h.orchestrator.getProgress(started.connect.id)
    expect(final?.test).toMatchObject({ answer: "confirm" })
    expect(h.provider.acks.map(a => a.text)).toContain("Already answered.")
    const listed = await h.orchestrator.listConnections()
    expect(listed[0]?.lastTest).toMatchObject({ status: "completed", answer: "confirm" })
  })

  it("rejects a callback from a foreign sender or chat, bound to the active card, chat and sender", async () => {
    const h = track(makeHarness())
    await h.orchestrator.start()
    const started = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    if (!started.ok) throw new Error("connect failed")
    h.provider.queue.push(messageUpdate(1, "owner", started.connect.pairingCode))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "paired")
    const testId = h.provider.cards[0]!.testId
    h.provider.queue.push(callbackUpdate(2, "owner", testId, "confirm", "other-chat"))
    h.provider.queue.push(callbackUpdate(3, "intruder", testId, "dismiss"))
    await until(async () => h.provider.acks.filter(a => a.text === "Not authorised.").length === 2)
    const still = await h.orchestrator.getProgress(started.connect.id)
    expect(still?.test?.state).toBe("waiting")
    h.provider.queue.push(callbackUpdate(4, "owner", testId, "confirm"))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "completed")
    expect((await h.orchestrator.getProgress(started.connect.id))?.test).toMatchObject({ answer: "confirm" })
  })

  it("rolls back a partial secret or store failure and reconciles interrupted staging on startup", async () => {
    const h = track(makeHarness())
    await h.orchestrator.start()
    const started = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    if (!started.ok) throw new Error("connect failed")
    h.secrets.failWrite = true
    h.provider.queue.push(messageUpdate(1, "s", started.connect.pairingCode))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "failed")
    expect((await h.orchestrator.getProgress(started.connect.id))?.error).toBe("secret_write_failed")
    expect(await h.store.loadConnections()).toEqual([])
    expect(await h.store.readStaging()).toBeUndefined()
    h.secrets.failWrite = false

    let failSave = true
    const failingStore: ReachConnectionStore = {
      loadConnections: () => h.store.loadConnections(),
      saveConnections: async connections => {
        if (failSave) throw new Error("disk full")
        await h.store.saveConnections(connections)
      },
      readStaging: () => h.store.readStaging(),
      writeStaging: entry => h.store.writeStaging(entry),
      clearStaging: () => h.store.clearStaging(),
    }
    const h2 = track(makeHarness({ store: failingStore }))
    await h2.orchestrator.start()
    const started2 = await h2.orchestrator.connect({ kind: "fake", proof: "secret-proof-2" })
    if (!started2.ok) throw new Error("connect failed")
    h2.provider.queue.push(messageUpdate(1, "s", started2.connect.pairingCode))
    await until(async () => (await h2.orchestrator.getProgress(started2.connect.id))?.status === "failed")
    expect((await h2.orchestrator.getProgress(started2.connect.id))?.error).toBe("store_failed")
    expect(h2.secrets.values.size).toBe(0)
    expect(h2.secrets.deleted.length).toBeGreaterThan(0)
    expect(await h2.store.readStaging()).toBeUndefined()

    // Interrupted staging: a secret written for a connection that was never published.
    failSave = false
    const staging: ReachStagingEntry = {
      connectionId: "rc_interrupted",
      secretRef: { service: "agentproto-reach", account: "fake:bot-9" },
      createdAt: new Date(h.clock.t).toISOString(),
    }
    await h.store.writeStaging(staging)
    h.secrets.values.set("agentproto-reach:fake:bot-9", "orphan-secret")
    const h3 = track(makeHarness({ store: h.store, secrets: h.secrets }))
    await h3.orchestrator.start()
    expect(h3.secrets.values.has("agentproto-reach:fake:bot-9")).toBe(false)
    expect(await h.store.readStaging()).toBeUndefined()
  })

  it("reports an unreadable saved secret, refuses unsupported storage and drops the code on restart", async () => {
    const h = track(makeHarness())
    await h.orchestrator.start()
    const started = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    if (!started.ok) throw new Error("connect failed")
    h.provider.queue.push(messageUpdate(1, "s", started.connect.pairingCode))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "paired")
    const testId = h.provider.cards[0]!.testId
    h.provider.queue.push(callbackUpdate(2, "s", testId))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "completed")
    const connectionId = (await h.orchestrator.listConnections())[0]!.id

    // Restart: old progress ids report daemon_restarted, saved cursor resumes,
    // a stale callback is rejected cleanly and the last result is preserved.
    h.orchestrator.stop()
    const restarted = track(
      makeHarness({
        store: h.store,
        secrets: h.secrets,
        pollTimeoutMs: 25,
        generation: "abcdef12",
      }),
    )
    await restarted.orchestrator.start()
    const oldProgress = await restarted.orchestrator.getProgress(started.connect.id)
    expect(oldProgress?.status).toBe("failed")
    expect(oldProgress?.error).toBe("daemon_restarted")
    await until(async () => restarted.provider.pollCalls.some(call => call.cursor === "3"))
    const before = await restarted.orchestrator.listConnections()
    expect(before[0]?.lastTest).toMatchObject({ status: "completed", answer: "confirm" })
    restarted.provider.queue.push(callbackUpdate(10, "s", testId))
    await until(async () => restarted.provider.acks.length >= 1)
    expect(restarted.provider.acks.at(-1)?.text).toBe("Already answered.")
    expect((await restarted.orchestrator.listConnections())[0]?.lastTest).toMatchObject({ answer: "confirm" })

    // A new test card works after restart, reading the stored secret.
    const testStart = await restarted.orchestrator.startTest(connectionId)
    if (!testStart.ok) throw new Error("startTest failed")
    expect(restarted.provider.cards).toHaveLength(1)
    const newTestId = restarted.provider.cards[0]!.testId
    restarted.provider.queue.push(callbackUpdate(11, "s", newTestId, "dismiss"))
    await until(async () => (await restarted.orchestrator.getProgress(testStart.id))?.status === "completed")
    expect((await restarted.orchestrator.getProgress(testStart.id))?.test).toMatchObject({
      state: "answered",
      answer: "dismiss",
    })

    h.secrets.failRead = true
    const unreadable = await restarted.orchestrator.listConnections()
    expect(unreadable[0]?.state).toBe("secret_unreadable")
    expect(unreadable[0]?.error).toBe("secret_unreadable")
    expect(await restarted.orchestrator.startTest(connectionId)).toEqual({
      ok: false,
      error: "secret_unreadable",
    })
    h.secrets.failRead = false
    restarted.provider.sendCardFailure = { error: "send_failed" }
    expect(await restarted.orchestrator.startTest(connectionId)).toEqual({
      ok: false,
      error: "send_failed",
    })
    restarted.provider.sendCardFailure = undefined

    h.secrets.backendId = "unsupported"
    const refused = await restarted.orchestrator.connect({ kind: "fake", proof: "x" })
    expect(refused).toEqual({ ok: false, error: "storage_unsupported" })
    h.secrets.backendId = "linux-file"
    const linux = await restarted.orchestrator.listConnections()
    expect(linux[0]?.storage).toEqual({
      id: "linux-file",
      label: "0600 file (no OS-level encryption)",
      osEncrypted: false,
    })
  })

  it("deduplicates by verified bot id and reports polling conflicts without deleting state", async () => {
    const h = track(makeHarness())
    await h.orchestrator.start()
    const first = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    if (!first.ok) throw new Error("connect failed")
    const second = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    expect(second).toMatchObject({ ok: false, error: "already_connected" })
    h.provider.queue.push(messageUpdate(1, "s", first.connect.pairingCode))
    await until(async () => (await h.orchestrator.getProgress(first.connect.id))?.status === "paired")
    const connectionId = (await h.orchestrator.listConnections())[0]!.id
    const again = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    expect(again).toEqual({ ok: false, error: "already_connected", existingId: connectionId })
    h.provider.pollFailure = { error: "poll_conflict", retryable: false }
    await until(async () => (await h.orchestrator.listConnections())[0]?.state === "poll_conflict")
    expect((await h.orchestrator.listConnections())[0]?.error).toBe("poll_conflict")
    expect(await h.store.loadConnections()).toHaveLength(1)
  })
})
