/**
 * REACH connect orchestrator: runs pairing and test sessions over the generic
 * `connect/v1` descriptor contract, enforces ownership and persists durable
 * connections.
 *
 * Pairing keeps its six-digit code in memory only. Only the initiating call
 * gets the code; progress reads never return it, or a token. Processing and
 * binding are serialized, the first sender of the valid code wins, five wrong
 * eligible codes destroy the pending pairing, and the code is erased on
 * consumption, expiry or lockout. A successful pairing writes the secret
 * first (through a staging entry), publishes the connection, then sends the
 * test card. Restart drops in-progress pairings and tests (progress ids carry
 * the daemon generation) and resumes saved connections from their cursor.
 */

import { randomBytes, randomInt, timingSafeEqual } from "node:crypto"
import type {
  ConnectDescriptor,
  ConnectErrorCode,
  ConnectIdentity,
  ConnectMessageEvent,
  ConnectUpdate,
  ConnectVerifyResult,
} from "@agentproto/reach"
import { CONNECT_CONTRACT_VERSION } from "@agentproto/reach"

import { reachSecretRef, type ReachSecretReadResult, type ReachSecretRef, type ReachSecretStore } from "./secrets.js"
import type { ReachConnectionRecord, ReachConnectionStore, ReachTestResult } from "./store.js"

export const PAIRING_TTL_MS = 10 * 60_000
export const TEST_TTL_MS = 10 * 60_000
export const MAX_CODE_ATTEMPTS = 5
const DEFAULT_VERIFY_RETRY_DELAYS_MS = [400, 1200, 3000] as const
const DEFAULT_POLL_RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000, 15000, 30000] as const
const DEFAULT_SEND_RETRY_DELAYS_MS = [250, 1000] as const
const DEFAULT_POLL_TIMEOUT_MS = 20_000
const MAX_RECENT_UPDATE_IDS = 32
const MAX_PROCESSED_IDS = 256

export interface ReachConnectOrchestratorOptions {
  descriptors: ReadonlyMap<string, ConnectDescriptor> | readonly ConnectDescriptor[]
  store: ReachConnectionStore
  secrets: ReachSecretStore
  now?: () => number
  generation?: string
  pollTimeoutMs?: number
  pairingTtlMs?: number
  testTtlMs?: number
  verifyRetryDelaysMs?: readonly number[]
  pollRetryDelaysMs?: readonly number[]
  sendRetryDelaysMs?: readonly number[]
  onError?: (err: unknown) => void
}

export interface ReachConnectTestProgress {
  state: "waiting" | "answered" | "failed"
  answer?: string
  answeredAt?: string
  error?: ConnectErrorCode
}

export interface ReachConnectProgress {
  id: string
  kind?: string
  status: "waiting_for_code" | "paired" | "waiting_for_answer" | "completed" | "failed"
  error?: ConnectErrorCode
  createdAt?: string
  expiresAt?: string
  connectionId?: string
  bot?: { id: string; username?: string; name?: string }
  pairing?: { attemptsUsed: number; attemptsRemaining: number }
  test?: ReachConnectTestProgress
  message?: string
}

export interface ReachConnectInitial {
  id: string
  kind: string
  pairingCode: string
  expiresAt: string
  bot: { id: string; username?: string; name?: string }
  storage: { id: string; label: string; osEncrypted: boolean }
}

export type ReachConnectStartResult =
  | { ok: true; connect: ReachConnectInitial }
  | { ok: false; error: ConnectErrorCode; existingId?: string }

export type ReachConnectionState =
  | "active"
  | "secret_unreadable"
  | "poll_conflict"
  | "webhook_active"
  | "proof_refused"
  | "storage_unsupported"
  | "stopped"

export interface ReachConnectionStatus {
  id: string
  kind: string
  bot: { id: string; username?: string; name?: string }
  chatId: string
  senderId: string
  createdAt: string
  storage: { id: string; label: string; osEncrypted: boolean }
  state: ReachConnectionState
  error?: ConnectErrorCode
  lastTest?: { testId: string; status: "completed" | "failed"; answer?: string; answeredAt?: string; error?: ConnectErrorCode }
}

export type ReachStartTestResult =
  | { ok: true; id: string; connectionId: string; kind: string; expiresAt: string }
  | { ok: false; error: ConnectErrorCode }

export interface ReachConnectOrchestrator {
  readonly generation: string
  start(): Promise<void>
  stop(): void
  connect(input: { kind: string; proof: string }): Promise<ReachConnectStartResult>
  getProgress(id: string): Promise<ReachConnectProgress | undefined>
  listConnections(): Promise<ReachConnectionStatus[]>
  startTest(connectionId: string): Promise<ReachStartTestResult>
}

interface ConnectSession {
  type: "connect"
  id: string
  kind: string
  descriptor: ConnectDescriptor
  proof: string
  bot: ConnectIdentity
  botKey: string
  code?: string
  createdAt: number
  expiresAt: number
  status: "waiting_for_code" | "paired" | "completed" | "failed"
  error?: ConnectErrorCode
  attempts: number
  pairedAt?: number
  connectionId?: string
  test?: { testId: string; state: "waiting" | "answered" | "failed"; answer?: string; answeredAt?: number; error?: ConnectErrorCode }
  poller?: PollerJob
}

interface TestSession {
  type: "test"
  id: string
  connectionId: string
  kind: string
  testId: string
  createdAt: number
  expiresAt: number
  status: "waiting_for_answer" | "completed" | "failed"
  error?: ConnectErrorCode
  answer?: string
  answeredAt?: number
}

type AnySession = ConnectSession | TestSession

interface ActiveTest {
  testId: string
  connectionId: string
  chatId: string
  senderId: string
  messageId?: string
  progressId: string
  startedAt: number
  expiresAt: number
  answered: boolean
}

interface PollerJob {
  botKey: string
  descriptor: ConnectDescriptor
  proof: string
  kind: string
  bot: ConnectIdentity
  abort: AbortController
  cursor?: string
  connectionId?: string
  pairingSessionId?: string
  processed: Set<string>
  done: Promise<void>
}

interface RuntimeReception {
  state: "polling" | "poll_conflict" | "webhook_active" | "proof_refused" | "stopped"
  error?: ConnectErrorCode
}

function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8")
  const bb = Buffer.from(b, "utf8")
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise(resolve => {
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    signal.addEventListener("abort", done, { once: true })
  })
}

function plainDelay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise(resolve => setTimeout(resolve, ms))
}

function botView(bot: ConnectIdentity): { id: string; username?: string; name?: string } {
  return {
    id: bot.botId,
    ...(bot.username !== undefined ? { username: bot.username } : {}),
    ...(bot.name !== undefined ? { name: bot.name } : {}),
  }
}

export function createReachConnectOrchestrator(
  opts: ReachConnectOrchestratorOptions,
): ReachConnectOrchestrator {
  const descriptorMap: Map<string, ConnectDescriptor> = new Map(
    Array.isArray(opts.descriptors)
      ? opts.descriptors.map(d => [d.kind, d] as const)
      : [...(opts.descriptors as ReadonlyMap<string, ConnectDescriptor>).entries()],
  )
  const store = opts.store
  const secrets = opts.secrets
  const now = opts.now ?? (() => Date.now())
  const generation = opts.generation ?? randomBytes(4).toString("hex")
  const pollTimeoutMs = opts.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS
  const pairingTtlMs = opts.pairingTtlMs ?? PAIRING_TTL_MS
  const testTtlMs = opts.testTtlMs ?? TEST_TTL_MS
  const verifyRetryDelays = opts.verifyRetryDelaysMs ?? DEFAULT_VERIFY_RETRY_DELAYS_MS
  const pollRetryDelays = opts.pollRetryDelaysMs ?? DEFAULT_POLL_RETRY_DELAYS_MS
  const sendRetryDelays = opts.sendRetryDelaysMs ?? DEFAULT_SEND_RETRY_DELAYS_MS
  const onError = opts.onError ?? (() => {})
  // Provider, store and secret errors may carry a URL or value: only the
  // error's class name reaches the log sink, never its message.
  const report = (err: unknown): void => {
    onError(new Error(err instanceof Error && err.name ? err.name : "error"))
  }
  async function readSecret(ref: ReachSecretRef): Promise<ReachSecretReadResult> {
    try {
      return await secrets.read(ref)
    } catch (err) {
      report(err)
      return { ok: false, error: "secret_unreadable" }
    }
  }

  const sessions = new Map<string, AnySession>()
  const connections: ReachConnectionRecord[] = []
  const pollers = new Map<string, PollerJob>()
  const pendingBots = new Set<string>()
  const activeTests = new Map<string, ActiveTest>()
  const receptions = new Map<string, RuntimeReception>()

  let chain: Promise<void> = Promise.resolve()
  function serialize<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = chain.then(fn, fn)
    chain = next.then(() => undefined, () => undefined)
    return next
  }

  let startPromise: Promise<void> | undefined
  function ensureStarted(): Promise<void> {
    if (!startPromise) {
      startPromise = serialize(async () => {
        let staging = await store.readStaging().catch(err => {
          report(err)
          return undefined
        })
        if (staging) {
          const loaded = await store.loadConnections().catch(err => {
            report(err)
            return []
          })
          if (loaded.some(c => c.id === staging!.connectionId)) {
            await store.clearStaging().catch(err => report(err))
          } else {
            await secrets.delete(staging.secretRef).catch(err => report(err))
            await store.clearStaging().catch(err => report(err))
          }
          staging = undefined
        }
        const loaded = await store.loadConnections().catch(err => {
          report(err)
          return []
        })
        connections.length = 0
        connections.push(...loaded)
        for (const conn of connections) {
          const read = await readSecret(conn.secretRef)
          if (!read.ok || typeof read.value !== "string") continue
          spawnConnectionPoller(conn, read.value)
        }
      })
    }
    return startPromise
  }

  function newProgressId(): string {
    return `${generation}.${randomBytes(12).toString("hex")}`
  }

  function newTestId(): string {
    return randomBytes(12).toString("hex")
  }

  function markProcessed(job: PollerJob, updateId: string): void {
    job.processed.add(updateId)
    if (job.processed.size > MAX_PROCESSED_IDS) {
      const first = job.processed.values().next().value as string | undefined
      if (first !== undefined) job.processed.delete(first)
    }
  }

  function spawnConnectionPoller(conn: ReachConnectionRecord, proof: string): void {
    const botKey = `${conn.kind}:${conn.botId}`
    if (pollers.has(botKey)) return
    const descriptor = descriptorMap.get(conn.kind)
    if (!descriptor) {
      receptions.set(conn.id, { state: "stopped", error: "unknown_kind" })
      return
    }
    spawnPoller({
      botKey,
      descriptor,
      proof,
      kind: conn.kind,
      bot: { botId: conn.botId, ...(conn.username !== undefined ? { username: conn.username } : {}), ...(conn.name !== undefined ? { name: conn.name } : {}) },
      abort: new AbortController(),
      ...(conn.cursor !== undefined ? { cursor: conn.cursor } : {}),
      connectionId: conn.id,
      processed: new Set(conn.recentUpdateIds ?? []),
      done: Promise.resolve(),
    })
  }

  function spawnPoller(job: PollerJob): PollerJob {
    pollers.set(job.botKey, job)
    job.done = runPoller(job).catch(err => report(err)).finally(() => {
      if (pollers.get(job.botKey) === job) pollers.delete(job.botKey)
    })
    return job
  }

  function findConnection(id: string): ReachConnectionRecord | undefined {
    return connections.find(c => c.id === id)
  }

  async function sendTestCard(
    descriptor: ConnectDescriptor,
    request: { proof: string; chatId: string; testId: string },
  ): Promise<{ ok: true; messageId?: string } | { ok: false; error: ConnectErrorCode }> {
    for (let attempt = 0; ; attempt++) {
      let result: Awaited<ReturnType<ConnectDescriptor["testCard"]["send"]>>
      try {
        result = await descriptor.testCard.send(request)
      } catch (err) {
        report(err)
        result = { ok: false, error: "send_failed", retryable: true }
      }
      if (result.ok) return result
      if (!result.retryable || attempt >= sendRetryDelays.length) {
        return { ok: false, error: result.error }
      }
      await plainDelay(sendRetryDelays[attempt] ?? 1000)
    }
  }

  async function acknowledge(
    descriptor: ConnectDescriptor,
    proof: string,
    callbackId: string,
    text: string,
  ): Promise<void> {
    try {
      await descriptor.testCard.acknowledge({ proof, callbackId, text })
    } catch (err) {
      report(err)
    }
  }

  function failConnectSession(session: ConnectSession, error: ConnectErrorCode): void {
    session.code = undefined
    session.status = "failed"
    session.error = error
    pendingBots.delete(session.botKey)
    if (session.connectionId && session.type === "connect") {
      const active = activeTests.get(session.connectionId)
      if (active && active.progressId === session.id) activeTests.delete(session.connectionId)
      if (session.test && session.test.state === "waiting") {
        session.test = { ...session.test, state: "failed", error }
      }
    } else {
      session.poller?.abort.abort()
    }
  }

  function expireTestSession(session: TestSession): void {
    if (session.status !== "waiting_for_answer") return
    session.status = "failed"
    session.error = "expired"
    const active = activeTests.get(session.connectionId)
    if (active && active.progressId === session.id) activeTests.delete(session.connectionId)
  }

  async function handlePollerFatal(job: PollerJob, error: ConnectErrorCode): Promise<void> {
    if (job.connectionId) {
      const state =
        error === "poll_conflict"
          ? "poll_conflict"
          : error === "webhook_active"
            ? "webhook_active"
            : error === "proof_refused"
              ? "proof_refused"
              : "stopped"
      receptions.set(job.connectionId, { state, error })
      return
    }
    if (job.pairingSessionId) {
      const session = sessions.get(job.pairingSessionId)
      if (session?.type === "connect") failConnectSession(session, error)
    }
  }

  async function persistConnectionCursor(job: PollerJob, conn: ReachConnectionRecord, update: ConnectUpdate): Promise<void> {
    conn.cursor = update.nextCursor
    const ids = [...(conn.recentUpdateIds ?? [])]
    if (!ids.includes(update.updateId)) ids.push(update.updateId)
    conn.recentUpdateIds = ids.slice(-MAX_RECENT_UPDATE_IDS)
    await store.saveConnections(connections)
    job.cursor = update.nextCursor
  }

  async function bindSession(
    job: PollerJob,
    session: ConnectSession,
    event: ConnectMessageEvent,
    update: ConnectUpdate,
  ): Promise<void> {
    session.code = undefined
    const connectionId = `rc_${randomBytes(12).toString("hex")}`
    const secretRef: ReachSecretRef = reachSecretRef(session.kind, session.bot.botId)
    const createdAt = new Date(now()).toISOString()
    const record: ReachConnectionRecord = {
      version: 1,
      id: connectionId,
      kind: session.kind,
      botId: session.bot.botId,
      ...(session.bot.username !== undefined ? { username: session.bot.username } : {}),
      ...(session.bot.name !== undefined ? { name: session.bot.name } : {}),
      chatId: event.chatId,
      senderId: event.senderId,
      secretRef,
      createdAt,
      cursor: update.nextCursor,
      recentUpdateIds: [update.updateId],
    }
    try {
      await store.writeStaging({ connectionId, secretRef, createdAt })
    } catch (err) {
      report(err)
      failConnectSession(session, "store_failed")
      return
    }
    try {
      await secrets.write(secretRef, session.proof)
    } catch (err) {
      report(err)
      await secrets.delete(secretRef).catch(err => report(err))
      await store.clearStaging().catch(err => report(err))
      failConnectSession(session, "secret_write_failed")
      return
    }
    connections.push(record)
    try {
      await store.saveConnections(connections)
    } catch (err) {
      report(err)
      connections.pop()
      await secrets.delete(secretRef).catch(err => report(err))
      await store.clearStaging().catch(err => report(err))
      failConnectSession(session, "store_failed")
      return
    }
    await store.clearStaging().catch(err => report(err))
    pendingBots.delete(session.botKey)
    job.connectionId = connectionId
    job.cursor = update.nextCursor
    markProcessed(job, update.updateId)
    session.status = "paired"
    session.pairedAt = now()
    session.connectionId = connectionId
    session.expiresAt = session.pairedAt + testTtlMs

    const testId = newTestId()
    const testStartedAt = now()
    const active: ActiveTest = {
      testId,
      connectionId,
      chatId: record.chatId,
      senderId: record.senderId,
      progressId: session.id,
      startedAt: testStartedAt,
      expiresAt: testStartedAt + testTtlMs,
      answered: false,
    }
    activeTests.set(connectionId, active)
    session.test = { testId, state: "waiting" }
    const sent = await sendTestCard(session.descriptor, {
      proof: session.proof,
      chatId: record.chatId,
      testId,
    })
    if (!sent.ok) {
      activeTests.delete(connectionId)
      session.test = { testId, state: "failed", error: sent.error }
      session.status = "failed"
      session.error = sent.error
    } else if (sent.messageId !== undefined) {
      active.messageId = sent.messageId
    }
  }

  async function handlePairingUpdate(job: PollerJob, update: ConnectUpdate): Promise<void> {
    const session = job.pairingSessionId ? sessions.get(job.pairingSessionId) : undefined
    if (!session || session.type !== "connect" || session.status !== "waiting_for_code") {
      markProcessed(job, update.updateId)
      job.cursor = update.nextCursor
      return
    }
    if (now() >= session.expiresAt) {
      failConnectSession(session, "expired")
      return
    }
    const event = update.event
    if (event.kind === "message") {
      const sentAt = event.sentAt !== undefined ? Date.parse(event.sentAt) : Number.NaN
      const predatesSession =
        Number.isFinite(sentAt) &&
        Math.floor(sentAt / 1000) < Math.floor(session.createdAt / 1000)
      if (!predatesSession && job.descriptor.binding.eligibleMessage(event)) {
        const candidate = event.text.trim()
        if (/^\d{6}$/.test(candidate)) {
          if (session.code !== undefined && constantTimeEqual(candidate, session.code)) {
            await bindSession(job, session, event, update)
            return
          }
          session.attempts += 1
          if (session.attempts >= MAX_CODE_ATTEMPTS) {
            failConnectSession(session, "bind_locked")
            return
          }
        }
      }
    }
    markProcessed(job, update.updateId)
    job.cursor = update.nextCursor
  }

  async function handleTestCallback(
    job: PollerJob,
    conn: ReachConnectionRecord,
    event: Extract<ConnectUpdate["event"], { kind: "callback" }>,
  ): Promise<void> {
    const parsed = job.descriptor.testCard.parseCallback(event.data)
    if (!parsed) return
    const active = activeTests.get(conn.id)
    if (!active) {
      const text = conn.lastTest?.testId === parsed.testId ? "Already answered." : "Expired or already answered."
      await acknowledge(job.descriptor, job.proof, event.callbackId, text)
      return
    }
    if (active.testId !== parsed.testId) {
      await acknowledge(job.descriptor, job.proof, event.callbackId, "Expired or already answered.")
      return
    }
    if (
      event.chatId !== conn.chatId ||
      event.senderId !== conn.senderId ||
      event.chatId !== active.chatId ||
      event.senderId !== active.senderId ||
      event.chatType !== "private" ||
      (active.messageId !== undefined &&
        event.messageId !== undefined &&
        active.messageId !== event.messageId)
    ) {
      await acknowledge(job.descriptor, job.proof, event.callbackId, "Not authorised.")
      return
    }
    if (now() >= active.expiresAt) {
      activeTests.delete(conn.id)
      const session = sessions.get(active.progressId)
      if (session?.type === "test") expireTestSession(session)
      else if (session?.type === "connect" && session.test?.state === "waiting") {
        session.test = { ...session.test, state: "failed", error: "expired" }
        session.status = "failed"
        session.error = "expired"
      }
      await acknowledge(job.descriptor, job.proof, event.callbackId, "Expired or already answered.")
      return
    }
    if (active.answered) {
      await acknowledge(job.descriptor, job.proof, event.callbackId, "Already answered.")
      return
    }
    active.answered = true
    activeTests.delete(conn.id)
    const answeredAt = now()
    const result: ReachTestResult = {
      testId: active.testId,
      status: "completed",
      answer: parsed.answer,
      startedAt: new Date(active.startedAt).toISOString(),
      answeredAt: new Date(answeredAt).toISOString(),
    }
    conn.lastTest = result
    const session = sessions.get(active.progressId)
    if (session?.type === "connect") {
      session.status = "completed"
      session.test = {
        testId: active.testId,
        state: "answered",
        answer: parsed.answer,
        answeredAt,
      }
    } else if (session?.type === "test") {
      session.status = "completed"
      session.answer = parsed.answer
      session.answeredAt = answeredAt
    }
    await acknowledge(job.descriptor, job.proof, event.callbackId, "Test recorded.")
  }

  async function handleUpdate(job: PollerJob, update: ConnectUpdate): Promise<void> {
    if (job.connectionId) {
      const conn = findConnection(job.connectionId)
      if (!conn) {
        job.abort.abort()
        return
      }
      if (!job.processed.has(update.updateId)) {
        const event = update.event
        if (event.kind === "callback") await handleTestCallback(job, conn, event)
        markProcessed(job, update.updateId)
      }
      await persistConnectionCursor(job, conn, update)
      return
    }
    if (job.processed.has(update.updateId)) {
      job.cursor = update.nextCursor
      return
    }
    await handlePairingUpdate(job, update)
  }

  async function runPoller(job: PollerJob): Promise<void> {
    let backoffIndex = 0
    while (!job.abort.signal.aborted) {
      let expire = false
      await serialize(() => {
        if (!job.connectionId && job.pairingSessionId) {
          const session = sessions.get(job.pairingSessionId)
          if (session?.type === "connect" && session.status === "waiting_for_code" && now() >= session.expiresAt) {
            failConnectSession(session, "expired")
            expire = true
          }
        }
      })
      if (expire || job.abort.signal.aborted) break
      let timeoutMs = pollTimeoutMs
      if (!job.connectionId && job.pairingSessionId) {
        const session = sessions.get(job.pairingSessionId)
        if (session?.type === "connect") timeoutMs = Math.max(0, Math.min(pollTimeoutMs, session.expiresAt - now()))
      }
      let result: Awaited<ReturnType<ConnectDescriptor["poll"]>>
      try {
        result = await job.descriptor.poll({
          proof: job.proof,
          ...(job.cursor !== undefined ? { cursor: job.cursor } : {}),
          timeoutMs,
          signal: job.abort.signal,
        })
      } catch (err) {
        report(err)
        result = { ok: false, error: "network_error", retryable: true }
      }
      if (job.abort.signal.aborted) break
      if (result.ok) {
        backoffIndex = 0
        if (job.cursor === undefined && result.cursor !== undefined) job.cursor = result.cursor
        for (const update of result.updates) {
          if (job.abort.signal.aborted) break
          try {
            await serialize(() => handleUpdate(job, update))
          } catch (err) {
            report(err)
            break
          }
        }
      } else if (
        result.error === "poll_conflict" ||
        result.error === "proof_refused" ||
        result.error === "webhook_active" ||
        !result.retryable
      ) {
        await serialize(() => handlePollerFatal(job, result.error))
        break
      } else {
        const delay = pollRetryDelays[Math.min(backoffIndex, pollRetryDelays.length - 1)] ?? 1000
        backoffIndex++
        await abortableDelay(delay, job.abort.signal)
      }
    }
  }

  async function connect(input: { kind: string; proof: string }): Promise<ReachConnectStartResult> {
    await ensureStarted()
    const descriptor = descriptorMap.get(input.kind)
    if (!descriptor) return { ok: false, error: "unknown_kind" }
    if (descriptor.contract !== CONNECT_CONTRACT_VERSION) return { ok: false, error: "internal_error" }
    const proof = input.proof
    let backend: Awaited<ReturnType<ReachSecretStore["backend"]>>
    try {
      backend = await secrets.backend()
    } catch (err) {
      report(err)
      return { ok: false, error: "storage_unsupported" }
    }
    if (backend.id === "unsupported") return { ok: false, error: "storage_unsupported" }

    let verification: ConnectVerifyResult
    for (let attempt = 0; ; attempt++) {
      try {
        verification = await descriptor.verify(proof)
      } catch (err) {
        report(err)
        verification = { ok: false, error: "network_error", retryable: true }
      }
      if (verification.ok) break
      if (!verification.retryable || attempt >= verifyRetryDelays.length) {
        return { ok: false, error: verification.error }
      }
      await plainDelay(verifyRetryDelays[attempt] ?? 1000)
    }
    const identity = verification.identity
    const botKey = `${input.kind}:${identity.botId}`

    return serialize(async () => {
      const existing = connections.find(c => c.kind === input.kind && c.botId === identity.botId)
      if (existing || pendingBots.has(botKey)) {
        return {
          ok: false as const,
          error: "already_connected" as const,
          ...(existing ? { existingId: existing.id } : {}),
        }
      }
      pendingBots.add(botKey)
      const id = newProgressId()
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0")
      const createdAt = now()
      const expiresAt = createdAt + pairingTtlMs
      const session: ConnectSession = {
        type: "connect",
        id,
        kind: input.kind,
        descriptor,
        proof,
        bot: identity,
        botKey,
        code,
        createdAt,
        expiresAt,
        status: "waiting_for_code",
        attempts: 0,
      }
      sessions.set(id, session)
      const job = spawnPoller({
        botKey,
        descriptor,
        proof,
        kind: input.kind,
        bot: identity,
        abort: new AbortController(),
        pairingSessionId: id,
        processed: new Set(),
        done: Promise.resolve(),
      })
      session.poller = job
      return {
        ok: true as const,
        connect: {
          id,
          kind: input.kind,
          pairingCode: code,
          expiresAt: new Date(expiresAt).toISOString(),
          bot: botView(identity),
          storage: { id: backend.id, label: backend.label, osEncrypted: backend.osEncrypted },
        },
      }
    })
  }

  function daemonRestartedProgress(id: string): ReachConnectProgress {
    return {
      id,
      status: "failed",
      error: "daemon_restarted",
      message: "the daemon restarted; the in-progress pairing or test expired. Run the command again.",
    }
  }

  async function getProgress(id: string): Promise<ReachConnectProgress | undefined> {
    await ensureStarted()
    const match = /^([0-9a-f]{8})\.[0-9a-f]{24}$/.exec(id)
    if (!match) return undefined
    if (match[1] !== generation) return daemonRestartedProgress(id)
    return serialize(() => {
      const session = sessions.get(id)
      if (!session) return undefined
      if (session.type === "connect") {
        if (session.status === "waiting_for_code" && now() >= session.expiresAt) {
          failConnectSession(session, "expired")
        } else if (session.status === "paired" && now() >= session.expiresAt) {
          failConnectSession(session, "expired")
        }
        const progress: ReachConnectProgress = {
          id: session.id,
          kind: session.kind,
          status: session.status,
          ...(session.error !== undefined ? { error: session.error } : {}),
          createdAt: new Date(session.createdAt).toISOString(),
          expiresAt: new Date(session.expiresAt).toISOString(),
          ...(session.connectionId !== undefined ? { connectionId: session.connectionId } : {}),
          bot: botView(session.bot),
          pairing: {
            attemptsUsed: session.attempts,
            attemptsRemaining: Math.max(0, MAX_CODE_ATTEMPTS - session.attempts),
          },
        }
        if (session.test) {
          progress.test = {
            state: session.test.state,
            ...(session.test.answer !== undefined ? { answer: session.test.answer } : {}),
            ...(session.test.answeredAt !== undefined
              ? { answeredAt: new Date(session.test.answeredAt).toISOString() }
              : {}),
            ...(session.test.error !== undefined ? { error: session.test.error } : {}),
          }
        }
        return progress
      }
      if (session.status === "waiting_for_answer" && now() >= session.expiresAt) expireTestSession(session)
      const testProgress: ReachConnectTestProgress = {
        state:
          session.status === "completed" ? "answered" : session.status === "failed" ? "failed" : "waiting",
        ...(session.answer !== undefined ? { answer: session.answer } : {}),
        ...(session.answeredAt !== undefined ? { answeredAt: new Date(session.answeredAt).toISOString() } : {}),
        ...(session.error !== undefined ? { error: session.error } : {}),
      }
      return {
        id: session.id,
        kind: session.kind,
        status: session.status,
        ...(session.error !== undefined ? { error: session.error } : {}),
        createdAt: new Date(session.createdAt).toISOString(),
        expiresAt: new Date(session.expiresAt).toISOString(),
        connectionId: session.connectionId,
        test: testProgress,
      }
    })
  }

  async function listConnections(): Promise<ReachConnectionStatus[]> {
    await ensureStarted()
    let backend: { id: string; label: string; osEncrypted: boolean }
    try {
      backend = await secrets.backend()
    } catch {
      backend = { id: "unsupported", label: "no secret backend", osEncrypted: false }
    }
    const out: ReachConnectionStatus[] = []
    for (const conn of connections) {
      const storage = { id: backend.id, label: backend.label, osEncrypted: backend.osEncrypted }
      const runtime = receptions.get(conn.id)
      let state: ReachConnectionState = "active"
      let error: ConnectErrorCode | undefined
      if (backend.id === "unsupported") {
        state = "storage_unsupported"
        error = "storage_unsupported"
      } else {
        const read = await readSecret(conn.secretRef)
        if (!read.ok && read.error === "storage_unsupported") {
          state = "storage_unsupported"
          error = "storage_unsupported"
        } else if (!read.ok) {
          state = "secret_unreadable"
          error = "secret_unreadable"
        } else if (runtime && runtime.state !== "polling") {
          state = runtime.state
          error = runtime.error
        }
      }
      out.push({
        id: conn.id,
        kind: conn.kind,
        bot: {
          id: conn.botId,
          ...(conn.username !== undefined ? { username: conn.username } : {}),
          ...(conn.name !== undefined ? { name: conn.name } : {}),
        },
        chatId: conn.chatId,
        senderId: conn.senderId,
        createdAt: conn.createdAt,
        storage,
        state,
        ...(error !== undefined ? { error } : {}),
        ...(conn.lastTest
          ? {
              lastTest: {
                testId: conn.lastTest.testId,
                status: conn.lastTest.status,
                ...(conn.lastTest.answer !== undefined ? { answer: conn.lastTest.answer } : {}),
                ...(conn.lastTest.answeredAt !== undefined ? { answeredAt: conn.lastTest.answeredAt } : {}),
                ...(conn.lastTest.error !== undefined ? { error: conn.lastTest.error } : {}),
              },
            }
          : {}),
      })
    }
    return out
  }

  async function startTest(connectionId: string): Promise<ReachStartTestResult> {
    await ensureStarted()
    return serialize(async () => {
      const conn = findConnection(connectionId)
      if (!conn) return { ok: false as const, error: "not_found" as const }
      const descriptor = descriptorMap.get(conn.kind)
      const id = newProgressId()
      const testId = newTestId()
      const createdAt = now()
      const expiresAt = createdAt + testTtlMs
      const session: TestSession = {
        type: "test",
        id,
        connectionId: conn.id,
        kind: conn.kind,
        testId,
        createdAt,
        expiresAt,
        status: "waiting_for_answer",
      }
      sessions.set(id, session)
      const previous = activeTests.get(conn.id)
      if (previous) {
        activeTests.delete(conn.id)
        const prevSession = sessions.get(previous.progressId)
        if (prevSession?.type === "test") expireTestSession(prevSession)
        else if (prevSession?.type === "connect" && prevSession.test?.state === "waiting") {
          prevSession.test = { ...prevSession.test, state: "failed", error: "expired" }
          prevSession.status = "failed"
          prevSession.error = "expired"
        }
      }
      if (!descriptor || descriptor.contract !== CONNECT_CONTRACT_VERSION) {
        session.status = "failed"
        session.error = "internal_error"
        return { ok: true as const, id, connectionId: conn.id, kind: conn.kind, expiresAt: new Date(expiresAt).toISOString() }
      }
      const active: ActiveTest = {
        testId,
        connectionId: conn.id,
        chatId: conn.chatId,
        senderId: conn.senderId,
        progressId: id,
        startedAt: createdAt,
        expiresAt,
        answered: false,
      }
      activeTests.set(conn.id, active)
      const read = await readSecret(conn.secretRef)
      if (!read.ok) {
        activeTests.delete(conn.id)
        session.status = "failed"
        session.error = read.error
        return { ok: true as const, id, connectionId: conn.id, kind: conn.kind, expiresAt: new Date(expiresAt).toISOString() }
      }
      const sent = await sendTestCard(descriptor, { proof: read.value, chatId: conn.chatId, testId })
      if (!sent.ok) {
        activeTests.delete(conn.id)
        session.status = "failed"
        session.error = sent.error
      } else if (sent.messageId !== undefined) {
        active.messageId = sent.messageId
      }
      return { ok: true as const, id, connectionId: conn.id, kind: conn.kind, expiresAt: new Date(expiresAt).toISOString() }
    })
  }

  function stop(): void {
    for (const job of pollers.values()) job.abort.abort()
    pollers.clear()
    for (const conn of connections) {
      receptions.set(conn.id, { state: "stopped" })
    }
  }

  return {
    generation,
    start: ensureStarted,
    stop,
    connect,
    getProgress,
    listConnections,
    startTest,
  }
}
