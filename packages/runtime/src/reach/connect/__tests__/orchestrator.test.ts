import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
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
import { StorageChangedError, type ReachSecretRef, type ReachSecretStore } from "../secrets.js"
import {
  createFileReachConnectionStore,
  ReachStoreLockedError,
  type ReachConnectionRecord,
  type ReachConnectionStore,
  type ReachStagingEntry,
} from "../store.js"

interface FakeProvider {
  descriptor: ConnectDescriptor
  queue: ConnectUpdate[]
  dequeued: ConnectUpdate[]
  pollCalls: ConnectPollRequest[]
  verifyCalls: number
  cards: Array<{ chatId: string; testId: string; messageId: string }>
  acks: Array<{ callbackId: string; text: string }>
  sendCardFailure?: { error: "send_failed"; retryable?: boolean }
  pollFailure?: { error: "poll_conflict" | "network_error" | "proof_refused"; retryable?: boolean }
  verifyFailure?: { error: "proof_refused" | "network_error" | "webhook_active"; retryable?: boolean }
  pollGate?: Promise<void>
  onPollEntered?: () => void
}

function fakeProvider(kind = "fake"): FakeProvider {
  const provider: FakeProvider = {
    queue: [],
    dequeued: [],
    pollCalls: [],
    verifyCalls: 0,
    cards: [],
    acks: [],
    descriptor: {} as ConnectDescriptor,
  }
  const descriptor: ConnectDescriptor = {
    contract: CONNECT_CONTRACT_VERSION,
    kind,
    proofPrompt: "fake credential",
    async verify() {
      provider.verifyCalls += 1
      if (provider.verifyFailure) return { ok: false, ...provider.verifyFailure }
      return { ok: true, identity: { botId: "bot-1", username: "fake_bot", name: "Fake Bot" } }
    },
    binding: {
      eligibleMessage: event => event.kind === "message" && event.chatType === "private",
    },
    async poll(request): Promise<ConnectPollResult> {
      provider.pollCalls.push(request)
      provider.onPollEntered?.()
      if (provider.pollGate) await provider.pollGate
      if (provider.pollFailure) return { ok: false, ...provider.pollFailure }
      const updates = provider.queue.splice(0)
      if (updates.length > 0) provider.dequeued.push(...updates)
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
        const messageId = "101"
        provider.cards.push({ chatId: request.chatId, testId: request.testId, messageId })
        return { ok: true, messageId }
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
  deleteCalls: Array<{ ref: ReachSecretRef; backendId: string }>
  failWrite: boolean
  failRead: boolean
  failDelete: boolean
  backendId: string
}

function secretKey(backendId: string, ref: ReachSecretRef | string): string {
  const id = typeof ref === "string" ? ref : `${ref.service}:${ref.account}`
  return `${backendId}\u0000${id}`
}

function fakeSecrets(): FakeSecrets {
  const values = new Map<string, string>()
  const deleted: ReachSecretRef[] = []
  const deleteCalls: Array<{ ref: ReachSecretRef; backendId: string }> = []
  const store: FakeSecrets = {
    values,
    deleted,
    deleteCalls,
    failWrite: false,
    failRead: false,
    failDelete: false,
    backendId: "fake-keychain",
    async backend() {
      return {
        id: store.backendId,
        label: store.backendId === "linux-file" ? "0600 file (no OS-level encryption)" : "Fake Keychain",
        osEncrypted: store.backendId !== "linux-file" && store.backendId !== "unsupported",
      }
    },
    async write(ref, value, opts) {
      if (opts.backendId !== store.backendId) {
        throw new StorageChangedError(opts.backendId, store.backendId)
      }
      if (store.failWrite) throw new Error("write failed")
      values.set(secretKey(opts.backendId, ref), value)
    },
    async read(ref, opts = {}) {
      const backendId = opts.backendId ?? store.backendId
      if (backendId === "unsupported") return { ok: false, error: "storage_unsupported" }
      if (store.failRead) return { ok: false, error: "secret_unreadable" }
      const value = values.get(secretKey(backendId, ref))
      return typeof value === "string" && value !== "" ? { ok: true, value } : { ok: false, error: "secret_unreadable" }
    },
    async delete(ref, backendId) {
      deleteCalls.push({ ref, backendId })
      if (store.failDelete) throw new Error("delete refused")
      deleted.push(ref)
      values.delete(secretKey(backendId, ref))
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

function makeHarness(
  over: Partial<ReachConnectOrchestratorOptions> & { generation?: string; dir?: string } = {},
): Harness {
  const { generation, dir: sharedDir, ...orchestratorOver } = over
  const dir = sharedDir ?? mkdtempSync(join(tmpdir(), "reach-connect-test-"))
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
    ...(generation !== undefined ? { generation } : {}),
    ...orchestratorOver,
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

function callbackUpdate(
  updateId: number,
  senderId: string,
  testId: string,
  answer = "confirm",
  chatId = senderId,
  messageId = "101",
): ConnectUpdate {
  return {
    updateId: String(updateId),
    nextCursor: String(updateId + 1),
    event: {
      kind: "callback",
      callbackId: `cb-${updateId}`,
      chatId,
      chatType: "private",
      senderId,
      messageId,
      data: `fake:test:${testId}:${answer}`,
    },
  }
}

let harnesses: Harness[] = []

function track(h: Harness): Harness {
  harnesses.push(h)
  return h
}

afterEach(async () => {
  for (const h of harnesses) {
    await h.orchestrator.stop().catch(() => undefined)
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
    h.provider.queue.push(messageUpdate(11, "s2", code, "group"))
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

  it("requires explicit plaintext storage acceptance before generating a code on the unencrypted backend", async () => {
    const h = track(makeHarness())
    h.secrets.backendId = "linux-file"
    await h.orchestrator.start()
    const refused = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    expect(refused).toEqual({ ok: false, error: "plaintext_storage_required" })
    expect(h.provider.verifyCalls).toBe(0)
    expect(h.secrets.values.size).toBe(0)

    const accepted = await h.orchestrator.connect({
      kind: "fake",
      proof: "secret-proof",
      acceptPlaintextStorage: true,
    })
    if (!accepted.ok) throw new Error("connect failed")
    expect(accepted.connect.storage).toEqual({
      id: "linux-file",
      label: "0600 file (no OS-level encryption)",
      osEncrypted: false,
    })
    h.provider.queue.push(messageUpdate(1, "s", accepted.connect.pairingCode))
    await until(async () => (await h.orchestrator.getProgress(accepted.connect.id))?.status === "paired")
    expect([...h.secrets.values.values()]).toEqual(["secret-proof"])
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
    h.provider.queue.push(messageUpdate(5, "e", "hello"))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.pairing?.attemptsUsed === 4)
    h.provider.queue.push(messageUpdate(6, "f", wrong))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "failed")
    const final = await h.orchestrator.getProgress(started.connect.id)
    expect(final?.error).toBe("bind_locked")
    expect(h.secrets.values.size).toBe(0)
    expect(await h.store.loadConnections()).toEqual([])
    const again = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    expect(again.ok).toBe(true)
    await h.orchestrator.stop()
  })

  it("expires a pending pairing after ten minutes, keeps its public result and stops its reader", async () => {
    const h = track(makeHarness())
    await h.orchestrator.start()
    const started = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    if (!started.ok) throw new Error("connect failed")
    await until(async () => h.provider.pollCalls.length >= 1)
    h.clock.t += 10 * 60_000
    const expired = await h.orchestrator.getProgress(started.connect.id)
    expect(expired?.status).toBe("failed")
    expect(expired?.error).toBe("expired")
    expect(JSON.stringify(expired)).not.toContain(started.connect.pairingCode)
    expect(await h.store.loadConnections()).toEqual([])
    expect(h.secrets.values.size).toBe(0)
    await until(async () => h.provider.pollCalls.every(call => call.signal?.aborted === true))
    const callsAfterExpiry = h.provider.pollCalls.length
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(h.provider.pollCalls.length).toBe(callsAfterExpiry)
    expect((await h.orchestrator.getProgress(started.connect.id))?.error).toBe("expired")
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

  it("rejects a callback from a foreign sender or chat, or without the card message id", async () => {
    const h = track(makeHarness())
    await h.orchestrator.start()
    const started = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    if (!started.ok) throw new Error("connect failed")
    h.provider.queue.push(messageUpdate(1, "owner", started.connect.pairingCode))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "paired")
    const testId = h.provider.cards[0]!.testId
    h.provider.queue.push(callbackUpdate(2, "owner", testId, "confirm", "other-chat"))
    h.provider.queue.push(callbackUpdate(3, "intruder", testId, "dismiss"))
    h.provider.queue.push({
      updateId: "4",
      nextCursor: "5",
      event: {
        kind: "callback",
        callbackId: "cb-4",
        chatId: "owner",
        chatType: "private",
        senderId: "owner",
        messageId: "",
        data: `fake:test:${testId}:confirm`,
      },
    })
    await until(async () => h.provider.acks.filter(a => a.text === "Not authorised.").length === 3)
    const still = await h.orchestrator.getProgress(started.connect.id)
    expect(still?.test?.state).toBe("waiting")
    h.provider.queue.push(callbackUpdate(5, "owner", testId, "confirm"))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "completed")
    expect((await h.orchestrator.getProgress(started.connect.id))?.test).toMatchObject({ answer: "confirm" })
  })

  it("persists the answer and cursor before announcing the test result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reach-connect-persist-"))
    const realStore = createFileReachConnectionStore({ dir })
    let failSave = false
    const failing: ReachConnectionStore = {
      loadConnections: () => realStore.loadConnections(),
      saveConnections: async connections => {
        if (failSave) throw new Error("disk full")
        await realStore.saveConnections(connections)
      },
      readStaging: () => realStore.readStaging(),
      writeStaging: entry => realStore.writeStaging(entry),
      clearStaging: () => realStore.clearStaging(),
      acquireLock: owner => realStore.acquireLock(owner),
      releaseLock: owner => realStore.releaseLock(owner),
    }
    const h = track(makeHarness({ store: failing }))
    try {
      await h.orchestrator.start()
      const started = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
      if (!started.ok) throw new Error("connect failed")
      h.provider.queue.push(messageUpdate(1, "s", started.connect.pairingCode))
      await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "paired")
      const testId = h.provider.cards[0]!.testId
      failSave = true
      h.provider.queue.push(callbackUpdate(2, "s", testId, "confirm"))
      await until(async () => h.provider.dequeued.some(update => update.updateId === "2"))
      await new Promise(resolve => setTimeout(resolve, 80))
      expect(h.provider.acks.some(a => a.text === "Test recorded.")).toBe(false)
      expect((await h.orchestrator.getProgress(started.connect.id))?.test?.state).toBe("waiting")
      expect(JSON.stringify(await realStore.loadConnections())).not.toContain('"answer":"confirm"')
      const receivedAt = h.clock.t
      h.clock.t += 24 * 60 * 60 * 1000
      failSave = false
      h.provider.queue.push(callbackUpdate(2, "s", testId, "confirm"))
      await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "completed")
      expect(h.provider.acks.at(-1)?.text).toBe("Test recorded.")
      expect((await realStore.loadConnections())[0]?.lastTest).toMatchObject({
        answer: "confirm",
        answeredAt: new Date(receivedAt).toISOString(),
      })
    } finally {
      await h.orchestrator.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("rolls back partial secret or store failure, keeps pending staging, and retries orphan deletion on restart", async () => {
    const h = track(makeHarness())
    await h.orchestrator.start()
    const first = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    if (!first.ok) throw new Error("connect failed")
    h.secrets.failWrite = true
    h.provider.queue.push(messageUpdate(1, "s", first.connect.pairingCode))
    await until(async () => (await h.orchestrator.getProgress(first.connect.id))?.status === "failed")
    expect((await h.orchestrator.getProgress(first.connect.id))?.error).toBe("secret_write_failed")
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
      acquireLock: owner => h.store.acquireLock(owner),
      releaseLock: owner => h.store.releaseLock(owner),
    }
    await h.orchestrator.stop()
    const h2 = track(makeHarness({ store: failingStore, secrets: h.secrets, dir: h.dir }))
    await h2.orchestrator.start()
    const started2 = await h2.orchestrator.connect({ kind: "fake", proof: "secret-proof-2" })
    if (!started2.ok) throw new Error("connect failed")
    h.secrets.failDelete = true
    h2.provider.queue.push(messageUpdate(1, "s", started2.connect.pairingCode))
    await until(async () => (await h2.orchestrator.getProgress(started2.connect.id))?.status === "failed")
    expect((await h2.orchestrator.getProgress(started2.connect.id))?.error).toBe("store_failed")
    expect(await h2.store.readStaging()).toBeDefined()
    expect([...h.secrets.values.values()]).toContain("secret-proof-2")
    const blocked = await h2.orchestrator.connect({ kind: "fake", proof: "secret-proof-3" })
    expect(blocked).toEqual({ ok: false, error: "storage_cleanup_pending" })
    await h2.orchestrator.stop()
    failSave = false

    h.secrets.failDelete = false
    const h3 = track(makeHarness({ store: h.store, secrets: h.secrets, dir: h.dir }))
    await h3.orchestrator.start()
    expect([...h.secrets.values.values()]).not.toContain("secret-proof-2")
    expect(await h.store.readStaging()).toBeUndefined()
    await h3.orchestrator.stop()

    // Interrupted staging with no connection is cleaned up on startup.
    const h4 = track(makeHarness())
    const staging: ReachStagingEntry = {
      connectionId: "rc_interrupted",
      secretRef: { service: "agentproto-reach", account: "fake:bot-9" },
      backend: "fake-keychain",
      createdAt: new Date(h4.clock.t).toISOString(),
    }
    await h4.store.writeStaging(staging)
    h4.secrets.values.set(secretKey("fake-keychain", "agentproto-reach:fake:bot-9"), "orphan-secret")
    const h5 = track(makeHarness({ store: h4.store, secrets: h4.secrets, dir: h4.dir }))
    await h4.orchestrator.stop()
    await h5.orchestrator.start()
    expect(h5.secrets.values.has(secretKey("fake-keychain", "agentproto-reach:fake:bot-9"))).toBe(false)
    expect(await h4.store.readStaging()).toBeUndefined()
  })

  it("suspends on an unreadable index without overwriting or deleting, then reloads and keeps existing connections", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reach-connect-unreadable-"))
    const store = createFileReachConnectionStore({ dir })
    const secrets = fakeSecrets()
    const recordA: ReachConnectionRecord = {
      version: 1,
      id: "rc_existing_a",
      kind: "fake",
      botId: "bot-A",
      username: "bot_a",
      chatId: "chat-a",
      senderId: "sender-a",
      secretRef: { service: "agentproto-reach", account: "fake:bot-A" },
      createdAt: new Date(1_700_000_000_000).toISOString(),
      cursor: "50",
      lastTest: { testId: "aaaa1111", status: "completed", answer: "confirm" },
    }
    await store.saveConnections([recordA])
    secrets.values.set(secretKey("fake-keychain", "agentproto-reach:fake:bot-A"), "secret-a")
    const before = readFileSync(join(dir, "connections.json"), "utf8")
    let failLoad = true
    const flaky: ReachConnectionStore = {
      loadConnections: async () => {
        if (failLoad) throw Object.assign(new Error("permission denied"), { code: "EACCES" })
        return store.loadConnections()
      },
      saveConnections: connections => store.saveConnections(connections),
      readStaging: () => store.readStaging(),
      writeStaging: entry => store.writeStaging(entry),
      clearStaging: () => store.clearStaging(),
      acquireLock: owner => store.acquireLock(owner),
      releaseLock: owner => store.releaseLock(owner),
    }
    const provider = fakeProvider()
    const basePoll = provider.descriptor.poll
    provider.descriptor.poll = async request => {
      if (request.proof !== "proof-b") {
        provider.pollCalls.push(request)
        await new Promise(resolve => setTimeout(resolve, 10))
        return { ok: true, updates: [] }
      }
      return basePoll(request)
    }
    const orchestrator = createReachConnectOrchestrator({
      descriptors: new Map([["fake", provider.descriptor]]),
      store: flaky,
      secrets,
      now: () => 1_700_000_000_000,
      verifyRetryDelaysMs: [1],
      pollRetryDelaysMs: [5],
      sendRetryDelaysMs: [1],
      pollTimeoutMs: 25,
      onError: () => undefined,
    })
    try {
      await orchestrator.start()
      const blocked = await orchestrator.connect({ kind: "fake", proof: "proof-b" })
      expect(blocked).toEqual({ ok: false, error: "store_failed" })
      expect(readFileSync(join(dir, "connections.json"), "utf8")).toBe(before)
      expect([...secrets.values.keys()]).toEqual([
        secretKey("fake-keychain", "agentproto-reach:fake:bot-A"),
      ])
      expect(await store.readStaging()).toBeUndefined()

      failLoad = false
      const started = await orchestrator.connect({ kind: "fake", proof: "proof-b" })
      if (!started.ok) throw new Error("connect failed")
      provider.queue.push(messageUpdate(1, "b", started.connect.pairingCode))
      await until(async () => (await orchestrator.getProgress(started.connect.id))?.status === "paired")
      const listed = await orchestrator.listConnections()
      expect(listed.map(c => c.id)).toContain("rc_existing_a")
      expect(listed).toHaveLength(2)
      const reloaded = await store.loadConnections()
      expect(reloaded.map(c => c.id)).toContain("rc_existing_a")
      expect(reloaded).toHaveLength(2)
    } finally {
      await orchestrator.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("does not reconcile or clear staging while the index is unreadable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reach-connect-unreadable-staging-"))
    const store = createFileReachConnectionStore({ dir })
    const secrets = fakeSecrets()
    const recordA: ReachConnectionRecord = {
      version: 1,
      id: "rc_a",
      kind: "fake",
      botId: "bot-A",
      chatId: "a",
      senderId: "a",
      secretRef: { service: "agentproto-reach", account: "fake:bot-A" },
      createdAt: new Date(1_700_000_000_000).toISOString(),
    }
    await store.saveConnections([recordA])
    await store.writeStaging({
      connectionId: "rc_a",
      secretRef: { service: "agentproto-reach", account: "fake:bot-A" },
      backend: "fake-keychain",
      createdAt: new Date(1_700_000_000_000).toISOString(),
    })
    secrets.values.set(secretKey("fake-keychain", "agentproto-reach:fake:bot-A"), "secret-a")
    let failLoad = true
    const flaky: ReachConnectionStore = {
      loadConnections: async () => {
        if (failLoad) throw Object.assign(new Error("permission denied"), { code: "EACCES" })
        return store.loadConnections()
      },
      saveConnections: connections => store.saveConnections(connections),
      readStaging: () => store.readStaging(),
      writeStaging: entry => store.writeStaging(entry),
      clearStaging: () => store.clearStaging(),
      acquireLock: owner => store.acquireLock(owner),
      releaseLock: owner => store.releaseLock(owner),
    }
    const provider = fakeProvider()
    const orchestrator = createReachConnectOrchestrator({
      descriptors: new Map([["fake", provider.descriptor]]),
      store: flaky,
      secrets,
      onError: () => undefined,
    })
    try {
      await orchestrator.start()
      expect(secrets.values.get(secretKey("fake-keychain", "agentproto-reach:fake:bot-A"))).toBe("secret-a")
      expect(await store.readStaging()).toBeDefined()
      failLoad = false
      const listed = await orchestrator.listConnections()
      expect(listed.map(c => c.id)).toEqual(["rc_a"])
      expect(secrets.values.get(secretKey("fake-keychain", "agentproto-reach:fake:bot-A"))).toBe("secret-a")
      expect(await store.readStaging()).toBeUndefined()
    } finally {
      await orchestrator.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("locks the store to one instance, refuses a second one clearly, and reclaims a stale lock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reach-connect-lock-"))
    const storeA = createFileReachConnectionStore({ dir })
    const storeB = createFileReachConnectionStore({ dir })
    const providerA = fakeProvider()
    const providerB = fakeProvider()
    const make = (store: ReachConnectionStore, provider: FakeProvider) =>
      createReachConnectOrchestrator({
        descriptors: new Map([["fake", provider.descriptor]]),
        store,
        secrets: fakeSecrets(),
        onError: () => undefined,
      })
    const a = make(storeA, providerA)
    const b = make(storeB, providerB)
    try {
      await a.start()
      await expect(b.start()).rejects.toBeInstanceOf(ReachStoreLockedError)
      await expect(b.start()).rejects.toThrow(/locked by another instance/)
      const refused = await b.connect({ kind: "fake", proof: "proof-b" })
      expect(refused).toEqual({ ok: false, error: "store_locked" })
      await a.stop()

      await b.start()
      await b.stop()
      writeFileSync(
        join(dir, "lock.json"),
        JSON.stringify({ pid: 999999, owner: "dead", startedAt: new Date().toISOString() }),
        { mode: 0o600 },
      )
      chmodSync(join(dir, "lock.json"), 0o600)
      const c = make(storeB, fakeProvider())
      await c.start()
      const lock = JSON.parse(readFileSync(join(dir, "lock.json"), "utf8")) as { pid: number; owner: string }
      expect(lock.pid).toBe(process.pid)
      expect(lock.owner).not.toBe("dead")
      await c.stop()
      expect(() => statSync(join(dir, "lock.json"))).toThrow()
    } finally {
      await a.stop().catch(() => undefined)
      await b.stop().catch(() => undefined)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("refuses queued update processing after stop", async () => {
    const h = track(makeHarness())
    await h.orchestrator.start()
    const started = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    if (!started.ok) throw new Error("connect failed")
    h.provider.queue.push(messageUpdate(1, "s", started.connect.pairingCode))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "paired")
    const connectionId = (await h.orchestrator.listConnections())[0]!.id
    const testId = h.provider.cards[0]!.testId

    let releasePoll!: () => void
    h.provider.pollGate = new Promise<void>(resolve => {
      releasePoll = resolve
    })
    let pollEntered!: () => void
    const inPoll = new Promise<void>(resolve => {
      pollEntered = resolve
    })
    h.provider.onPollEntered = () => {
      h.provider.onPollEntered = undefined
      pollEntered()
    }
    await inPoll

    let releaseRead!: () => void
    const gate = new Promise<void>(resolve => {
      releaseRead = resolve
    })
    let readBlocked!: () => void
    const blocked = new Promise<void>(resolve => {
      readBlocked = resolve
    })
    let first = true
    const realRead = h.secrets.read.bind(h.secrets)
    h.secrets.read = async ref => {
      if (first) {
        first = false
        readBlocked()
        await gate
      }
      return realRead(ref)
    }
    try {
      const testStart = h.orchestrator.startTest(connectionId)
      await blocked
      h.provider.queue.push(callbackUpdate(2, "s", testId, "confirm"))
      releasePoll()
      await until(async () => h.provider.dequeued.some(update => update.updateId === "2"))
      await new Promise(resolve => setTimeout(resolve, 15))
      const stopping = h.orchestrator.stop()
      releaseRead()
      expect(await testStart).toEqual({ ok: false, error: "cancelled" })
      await stopping
      expect(h.provider.acks.some(a => a.text === "Test recorded.")).toBe(false)
      const file = join(h.dir, "connections.json")
      expect(JSON.stringify(JSON.parse(readFileSync(file, "utf8")))).not.toContain('"answer":"confirm"')
    } finally {
      releasePoll()
      releaseRead()
    }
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

    await h.orchestrator.stop()
    const restarted = track(
      makeHarness({
        store: h.store,
        secrets: h.secrets,
        pollTimeoutMs: 25,
        generation: "abcdef12",
        dir: h.dir,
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

  it("refuses a backend change at write time without writing anything or falling back to plaintext", async () => {
    const h = track(makeHarness())
    await h.orchestrator.start()
    const started = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    if (!started.ok) throw new Error("connect failed")
    h.secrets.backendId = "linux-file" // Secret Service vanished after the code was generated
    h.provider.queue.push(messageUpdate(1, "s", started.connect.pairingCode))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "failed")
    const progress = await h.orchestrator.getProgress(started.connect.id)
    expect(progress?.error).toBe("storage_changed")
    expect(h.secrets.values.size).toBe(0)
    expect(h.secrets.deleteCalls).toHaveLength(0)
    expect(await h.store.loadConnections()).toEqual([])
    expect(await h.store.readStaging()).toBeUndefined()
  })

  it("writes the backend used into the journal and deletes from that backend after the default changes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reach-connect-journal-backend-"))
    const realStore = createFileReachConnectionStore({ dir })
    let failSave = true
    const failing: ReachConnectionStore = {
      loadConnections: () => realStore.loadConnections(),
      saveConnections: async connections => {
        if (failSave) throw new Error("disk full")
        await realStore.saveConnections(connections)
      },
      readStaging: () => realStore.readStaging(),
      writeStaging: entry => realStore.writeStaging(entry),
      clearStaging: () => realStore.clearStaging(),
      acquireLock: owner => realStore.acquireLock(owner),
      releaseLock: owner => realStore.releaseLock(owner),
    }
    const h = track(makeHarness({ store: failing }))
    try {
      h.secrets.backendId = "linux-file"
      await h.orchestrator.start()
      const started = await h.orchestrator.connect({
        kind: "fake",
        proof: "secret-proof",
        acceptPlaintextStorage: true,
      })
      if (!started.ok) throw new Error("connect failed")
      h.secrets.failDelete = true
      h.provider.queue.push(messageUpdate(1, "s", started.connect.pairingCode))
      await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "failed")
      expect((await h.orchestrator.getProgress(started.connect.id))?.error).toBe("store_failed")
      expect((await realStore.readStaging())?.backend).toBe("linux-file")
      const ref = { service: "agentproto-reach", account: "fake:bot-1" }
      expect(h.secrets.values.get(secretKey("linux-file", ref))).toBe("secret-proof")

      await h.orchestrator.stop()
      failSave = false
      h.secrets.failDelete = false
      h.secrets.backendId = "fake-keychain" // Secret Service is back; the journal still targets the file backend
      const restarted = track(makeHarness({ store: failing, secrets: h.secrets }))
      await restarted.orchestrator.start()
      expect(h.secrets.values.get(secretKey("linux-file", ref))).toBeUndefined()
      expect(await realStore.readStaging()).toBeUndefined()
      expect(h.secrets.deleteCalls.at(-1)?.backendId).toBe("linux-file")
    } finally {
      await h.orchestrator.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("bounds a hanging secret-store call and stop releases the lock after the bounded wait", async () => {
    const h = track(makeHarness({ secretOpTimeoutMs: 30 }))
    await h.orchestrator.start()
    const started = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
    if (!started.ok) throw new Error("connect failed")
    h.provider.queue.push(messageUpdate(1, "s", started.connect.pairingCode))
    await until(async () => (await h.orchestrator.getProgress(started.connect.id))?.status === "paired")
    const connectionId = (await h.orchestrator.listConnections())[0]!.id
    const realRead = h.secrets.read.bind(h.secrets)
    h.secrets.read = () => new Promise(() => undefined)
    const timedOut = await h.orchestrator.startTest(connectionId)
    expect(timedOut).toEqual({ ok: false, error: "secret_unreadable" })

    h.secrets.read = () => new Promise(() => undefined)
    const pending = h.orchestrator.startTest(connectionId)
    await new Promise(resolve => setTimeout(resolve, 15))
    const stopWaitMs = 40
    const startedAt = Date.now()
    await h.orchestrator.stop()
    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(existsSync(join(h.dir, "lock.json"))).toBe(false)
    expect(await pending).toEqual({ ok: false, error: "cancelled" })
    h.secrets.read = realRead
  })

  it("holds the store lock until an in-flight save finishes after stop times out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reach-connect-stop-save-"))
    const realStore = createFileReachConnectionStore({ dir })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let saving = false
    const h = track(makeHarness({
      dir,
      stopWaitMs: 30,
      store: {
        ...realStore,
        saveConnections: async records => {
          saving = true
          await gate
          await realStore.saveConnections(records)
        },
      },
    }))
    const contender = createFileReachConnectionStore({ dir })
    try {
      await h.orchestrator.start()
      const started = await h.orchestrator.connect({ kind: "fake", proof: "secret-proof" })
      if (!started.ok) throw new Error("connect failed")
      h.provider.queue.push(messageUpdate(1, "s", started.connect.pairingCode))
      await until(async () => saving)
      await h.orchestrator.stop()
      await expect(contender.acquireLock("contender")).rejects.toThrow()
      release()
      await until(async () => !existsSync(join(dir, "lock.json")))
      await contender.acquireLock("contender")
      await contender.releaseLock("contender")
    } finally {
      release()
      await h.orchestrator.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("never exposes an empty lock file and refuses a concurrent first writer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reach-connect-lock-publish-"))
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let paused!: () => void
    const didPause = new Promise<void>(resolve => {
      paused = resolve
    })
    const storeA = createFileReachConnectionStore({
      dir,
      hooks: {
        beforeLockPublish: async () => {
          paused()
          await gate
        },
      },
    })
    const storeB = createFileReachConnectionStore({ dir })
    try {
      const aResult = storeA.acquireLock("owner-a").then(
        () => null,
        err => err,
      )
      await didPause
      expect(existsSync(join(dir, "lock.json"))).toBe(false)
      await expect(storeB.acquireLock("owner-b")).rejects.toBeInstanceOf(ReachStoreLockedError)
      release()
      expect(await aResult).toBeNull()
      const lock = JSON.parse(readFileSync(join(dir, "lock.json"), "utf8")) as {
        pid: number
        owner: string
        startedAt: string
      }
      expect(lock.owner).toBe("owner-a")
      expect(lock.pid).toBe(process.pid)
      expect(lock.startedAt).toBeTruthy()
      await storeA.releaseLock("owner-a")
    } finally {
      release()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reclaims a dead lock without dropping a live lock taken in between", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reach-connect-lock-reclaim-"))
    writeFileSync(
      join(dir, "lock.json"),
      JSON.stringify({
        pid: 999999,
        owner: "dead-owner",
        token: "dead-token",
        startedAt: new Date(Date.now() - 60_000).toISOString(),
      }),
      { mode: 0o600 },
    )
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let paused!: () => void
    const didPause = new Promise<void>(resolve => {
      paused = resolve
    })
    const storeB = createFileReachConnectionStore({
      dir,
      hooks: {
        beforeLockReclaim: async () => {
          paused()
          await gate
        },
      },
    })
    const storeA = createFileReachConnectionStore({ dir })
    try {
      const bResult = storeB.acquireLock("owner-b").then(
        () => null,
        err => err,
      )
      await didPause
      await storeA.acquireLock("owner-a")
      release()
      expect(await bResult).toBeInstanceOf(ReachStoreLockedError)
      const lock = JSON.parse(readFileSync(join(dir, "lock.json"), "utf8")) as { owner: string }
      expect(lock.owner).toBe("owner-a")
      const storeC = createFileReachConnectionStore({ dir })
      await expect(storeC.acquireLock("owner-c")).rejects.toBeInstanceOf(ReachStoreLockedError)
      const still = JSON.parse(readFileSync(join(dir, "lock.json"), "utf8")) as { owner: string }
      expect(still.owner).toBe("owner-a")
      await storeA.releaseLock("owner-a")
    } finally {
      release()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("continues releasing the store after a live guard outlasts the shutdown budget", async () => {
    const h = track(makeHarness({ stopWaitMs: 30 }))
    await h.orchestrator.start()
    const lockPath = join(h.dir, "lock.json")
    const guardPath = `${lockPath}.guard`
    writeFileSync(guardPath, readFileSync(lockPath))
    try {
      await h.orchestrator.stop()
      await new Promise(resolve => setTimeout(resolve, 400))
      expect(existsSync(lockPath)).toBe(true)
    } finally {
      rmSync(guardPath)
    }
    await until(async () => !existsSync(lockPath))
    const next = createFileReachConnectionStore({ dir: h.dir })
    await next.acquireLock("next")
    await next.releaseLock("next")
  })

  it("reports the recovery command when a crashed process leaves a store guard", async () => {
    const h = track(makeHarness())
    const guard = join(h.dir, "lock.json.guard")
    writeFileSync(guard, JSON.stringify({
      pid: 2_147_483_647,
      owner: "crashed",
      token: "guard",
      startedAt: new Date().toISOString(),
    }))
    await expect(h.orchestrator.start()).rejects.toThrow(guard)
    await expect(h.orchestrator.start()).rejects.toThrow(
      process.platform === "win32" ? "Remove-Item -LiteralPath" : "rm --",
    )
    expect(existsSync(guard)).toBe(true)
    rmSync(guard)
    await h.orchestrator.start()
  })

  it("releases the lock if stop is called while acquireLock is in flight", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reach-connect-stop-start-"))
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let paused!: () => void
    const didPause = new Promise<void>(resolve => {
      paused = resolve
    })
    const slowStore = createFileReachConnectionStore({
      dir,
      hooks: {
        beforeLockPublish: async () => {
          paused()
          await gate
        },
      },
    })
    const h = track(makeHarness({ store: slowStore, dir }))
    try {
      const starting = h.orchestrator.start().then(
        () => null,
        err => err,
      )
      await didPause
      await h.orchestrator.stop()
      release()
      expect(await starting).toBeInstanceOf(Error)
      expect(String(await starting)).toContain("cancelled")
      expect(existsSync(join(dir, "lock.json"))).toBe(false)
      const next = track(makeHarness({ store: createFileReachConnectionStore({ dir }), dir }))
      await next.orchestrator.start()
      await next.orchestrator.stop()
    } finally {
      release()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("rejects malformed optional record fields as an unreadable index", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reach-connect-bad-index-"))
    const store = createFileReachConnectionStore({ dir })
    try {
      writeFileSync(
        join(dir, "connections.json"),
        JSON.stringify({
          version: 1,
          connections: [
            {
              version: 1,
              id: "rc_bad",
              kind: "fake",
              botId: "bot",
              chatId: "c",
              senderId: "s",
              createdAt: new Date().toISOString(),
              secretRef: { service: "agentproto-reach", account: "fake:bot" },
              recentUpdateIds: "not-an-array",
            },
          ],
        }),
        { mode: 0o600 },
      )
      await expect(store.loadConnections()).rejects.toThrow(/invalid entry/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reclaims a lock whose pid now names an unrelated live process", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reach-connect-lock-pid-reuse-"))
    writeFileSync(
      join(dir, "lock.json"),
      JSON.stringify({
        pid: process.pid,
        owner: "old-owner",
        token: "old-token",
        startedAt: "2000-01-01T00:00:00.000Z",
        processStartedAt: Date.parse("2000-01-01T00:00:00.000Z"),
      }),
      { mode: 0o600 },
    )
    const store = createFileReachConnectionStore({ dir })
    try {
      await store.acquireLock("new-owner")
      const lock = JSON.parse(readFileSync(join(dir, "lock.json"), "utf8")) as { owner: string; pid: number }
      expect(lock.owner).toBe("new-owner")
      expect(lock.pid).toBe(process.pid)
      await store.releaseLock("new-owner")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
