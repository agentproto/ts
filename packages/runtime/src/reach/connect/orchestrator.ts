/**
 * REACH connect orchestrator: runs pairing and test sessions over the generic
 * `connect/v1` descriptor contract, enforces ownership and persists durable
 * connections.
 *
 * Pairing keeps its six-digit code in memory only. Only the initiating call
 * gets the code; progress reads never return it, or a token. The secret lives
 * only on the running poller job, never on a progress session, and is cleared
 * when the job ends. Processing and binding are serialized, the first sender
 * of the valid code wins, five wrong eligible codes destroy the pending
 * pairing, and the code is erased on consumption, expiry or lockout. A
 * successful pairing writes the secret first (through a staging entry that is
 * kept until cleanup is confirmed), publishes the connection, then sends the
 * test card. Restart drops in-progress pairings and tests (progress ids carry
 * the daemon generation) and resumes saved connections from their cursor.
 */

import { randomBytes, randomInt, timingSafeEqual } from "node:crypto"
import type {
  ConnectDescriptor,
  ConnectErrorCode,
  ConnectIdentity,
  ConnectMessageEvent,
  ConnectTestAnswer,
  ConnectUpdate,
  ConnectVerifyResult,
} from "@agentproto/reach"
import { CONNECT_CONTRACT_VERSION } from "@agentproto/reach"

import {
  reachSecretRef,
  StorageChangedError,
  type ReachSecretReadResult,
  type ReachSecretRef,
  type ReachSecretStore,
} from "./secrets.js"
import {
  ReachStoreLockedError,
  type ReachConnectionRecord,
  type ReachConnectionStore,
  type ReachStagingEntry,
  type ReachTestResult,
} from "./store.js"

export const PAIRING_TTL_MS = 10 * 60_000
export const TEST_TTL_MS = 10 * 60_000
export const MAX_CODE_ATTEMPTS = 5
const DEFAULT_VERIFY_RETRY_DELAYS_MS = [400, 1200, 3000] as const
const DEFAULT_POLL_RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000, 15000, 30000] as const
const DEFAULT_SEND_RETRY_DELAYS_MS = [250, 1000] as const
const DEFAULT_POLL_TIMEOUT_MS = 20_000
const MAX_RECENT_UPDATE_IDS = 32
const MAX_PROCESSED_IDS = 256
const MAX_RETAINED_SESSIONS = 200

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
  /** Bound on one secret-store call (default 10 s). */
  secretOpTimeoutMs?: number
  /** Bound on waiting for in-flight jobs/queue during stop (default 5 s). */
  stopWaitMs?: number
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
  | { ok: false; error: ConnectErrorCode; message?: string; existingId?: string }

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
  | { ok: false; error: ConnectErrorCode; message?: string }

export interface ReachConnectOrchestrator {
  readonly generation: string
  start(): Promise<void>
  stop(): Promise<void>
  connect(input: { kind: string; proof: string; acceptPlaintextStorage?: boolean }): Promise<ReachConnectStartResult>
  getProgress(id: string): Promise<ReachConnectProgress | undefined>
  listConnections(): Promise<ReachConnectionStatus[]>
  startTest(connectionId: string): Promise<ReachStartTestResult>
}

interface ConnectSession {
  type: "connect"
  id: string
  kind: string
  descriptor: ConnectDescriptor
  bot: ConnectIdentity
  botKey: string
  /** Backend announced to the caller; frozen for the pairing write. */
  backendId: string
  code?: string
  createdAt: number
  expiresAt: number
  status: "waiting_for_code" | "paired" | "completed" | "failed"
  error?: ConnectErrorCode
  attempts: number
  pairedAt?: number
  connectionId?: string
  test?: { testId: string; state: "waiting" | "answered" | "failed"; answer?: string; answeredAt?: number; error?: ConnectErrorCode }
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
  /** Required: a click must name this exact card message. */
  messageId: string
  progressId: string
  startedAt: number
  expiresAt: number
  answered: boolean
}

type TestClickOutcome =
  | { kind: "ignore" }
  | { kind: "reject"; text: string }
  | { kind: "accept"; active: ActiveTest; parsed: ConnectTestAnswer }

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
  pendingAnswer?: { updateId: string; outcome: Extract<TestClickOutcome, { kind: "accept" }>; answeredAt: number }
  processed: Set<string>
  done: Promise<void>
}

interface RuntimeReception {
  state: "polling" | "poll_conflict" | "webhook_active" | "proof_refused" | "stopped"
  error?: ConnectErrorCode
}

type ReadyResult = { ok: true } | { ok: false; error: ConnectErrorCode; message?: string }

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
  const secretOpTimeoutMs = opts.secretOpTimeoutMs ?? 10_000
  const stopWaitMs = opts.stopWaitMs ?? 5_000
  const onError = opts.onError ?? (() => {})

  const owner = randomBytes(8).toString("hex")
  const stopController = new AbortController()
  let stopping = false
  let stopPromise: Promise<void> | undefined
  let lockHeld = false
  let ready = false
  let stagingPending = false
  let initialStart: Promise<void> | undefined

  const sessions = new Map<string, AnySession>()
  const connections: ReachConnectionRecord[] = []
  const pollers = new Map<string, PollerJob>()
  const pendingBots = new Set<string>()
  const activeTests = new Map<string, ActiveTest>()
  const receptions = new Map<string, RuntimeReception>()

  // Provider, store and secret errors may carry a URL or value: only the
  // error's class name reaches the error reporter, never its message.
  const report = (err: unknown): void => {
    onError(new Error(err instanceof Error && err.name ? err.name : "error"))
  }
  async function boundedSecretCall<T>(
    fn: () => Promise<T>,
    signal: AbortSignal = stopController.signal,
  ): Promise<T> {
    if (signal.aborted) throw new Error("cancelled")
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    try {
      return await Promise.race([
        fn(),
        new Promise<never>((_, reject) => {
          onAbort = () => reject(new Error("cancelled"))
          signal.addEventListener("abort", onAbort, { once: true })
          timer = setTimeout(() => reject(new Error("timeout")), secretOpTimeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort) signal.removeEventListener("abort", onAbort)
    }
  }

  async function readSecret(ref: ReachSecretRef, backendId?: string): Promise<ReachSecretReadResult> {
    try {
      return await boundedSecretCall(() =>
        secrets.read(ref, {
          ...(backendId !== undefined ? { backendId } : {}),
          signal: stopController.signal,
        }),
      )
    } catch (err) {
      report(err)
      return { ok: false, error: "secret_unreadable" }
    }
  }

  let chain: Promise<void> = Promise.resolve()
  function serialize<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = chain.then(fn, fn)
    chain = next.then(() => undefined, () => undefined)
    return next
  }

  function pruneSessions(): void {
    if (sessions.size <= MAX_RETAINED_SESSIONS) return
    for (const [id, session] of sessions) {
      if (sessions.size <= MAX_RETAINED_SESSIONS) break
      const terminal = session.status === "failed" || session.status === "completed"
      if (terminal) sessions.delete(id)
    }
  }

  async function cleanupStagingEntry(entry: ReachStagingEntry): Promise<void> {
    try {
      await boundedSecretCall(() =>
        secrets.delete(entry.secretRef, entry.backend, { signal: stopController.signal }),
      )
      await store.clearStaging()
      stagingPending = false
    } catch (err) {
      report(err)
      stagingPending = true
    }
  }

  async function loadStateLocked(): Promise<void> {
    // Read both files first: an unreadable index or staging journal suspends
    // everything, before any delete, clear or connection change.
    const loaded = await store.loadConnections()
    const staging = await store.readStaging()
    connections.length = 0
    connections.push(...loaded)
    if (staging) {
      if (loaded.some(c => c.id === staging.connectionId)) {
        try {
          await store.clearStaging()
          stagingPending = false
        } catch (err) {
          report(err)
          stagingPending = true
        }
      } else {
        await cleanupStagingEntry(staging)
      }
    } else {
      stagingPending = false
    }
    for (const conn of connections) {
      const botKey = `${conn.kind}:${conn.botId}`
      if (pollers.has(botKey)) continue
      const read = await readSecret(conn.secretRef, conn.secretBackend)
      if (!read.ok) continue
      spawnConnectionPoller(conn, read.value)
    }
  }

  /** Retry a pending staging cleanup; false while the entry cannot be retired. */
  async function settleStagingLocked(): Promise<boolean> {
    let staging: ReachStagingEntry | undefined
    try {
      staging = await store.readStaging()
    } catch (err) {
      report(err)
      return false
    }
    if (!staging) {
      stagingPending = false
      return true
    }
    if (connections.some(c => c.id === staging.connectionId)) {
      try {
        await store.clearStaging()
        stagingPending = false
        return true
      } catch (err) {
        report(err)
        stagingPending = true
        return false
      }
    }
    await cleanupStagingEntry(staging)
    return !stagingPending
  }

  async function releaseStoreLock(): Promise<void> {
    await store.releaseLock(owner)
    lockHeld = false
  }

  function ensureStarted(): Promise<void> {
    if (stopping) return Promise.reject(new Error("cancelled"))
    if (!initialStart) {
      initialStart = (async () => {
        await store.acquireLock(owner)
        lockHeld = true
        if (stopping) {
          try {
            await releaseStoreLock()
          } catch (err) {
            report(err)
            stopPromise = undefined
          }
          throw new Error("cancelled")
        }
        try {
          await serialize(async () => {
            if (stopping) return
            await loadStateLocked()
            ready = true
          })
        } catch (err) {
          // Unreadable metadata: stay suspended, never touch the files.
          report(err)
          ready = false
        }
      })().catch(err => {
        initialStart = undefined
        throw err
      })
    }
    return initialStart
  }

  async function ensureReady(): Promise<ReadyResult> {
    if (stopping) return { ok: false, error: "cancelled" }
    try {
      await ensureStarted()
    } catch (err) {
      report(err)
      if (err instanceof ReachStoreLockedError) {
        return { ok: false, error: "store_locked", ...(err.detail ? { message: err.detail } : {}) }
      }
      return { ok: false, error: "store_failed" }
    }
    if (ready) return { ok: true }
    try {
      await serialize(async () => {
        if (stopping || ready) return
        await loadStateLocked()
        ready = true
      })
    } catch (err) {
      report(err)
    }
    if (stopping) return { ok: false, error: "cancelled" }
    return ready ? { ok: true } : { ok: false, error: "store_failed" }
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
    job.done = runPoller(job)
      .catch(err => report(err))
      .finally(() => {
        job.proof = ""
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
  ): Promise<{ ok: true; messageId: string } | { ok: false; error: ConnectErrorCode }> {
    for (let attempt = 0; ; attempt++) {
      if (stopping) return { ok: false, error: "cancelled" }
      let result: Awaited<ReturnType<ConnectDescriptor["testCard"]["send"]>>
      try {
        result = await descriptor.testCard.send({ ...request, signal: stopController.signal })
      } catch (err) {
        if (stopping) return { ok: false, error: "cancelled" }
        report(err)
        result = { ok: false, error: "send_failed", retryable: true }
      }
      if (result.ok) {
        if (typeof result.messageId !== "string" || result.messageId === "") {
          return { ok: false, error: "send_failed" }
        }
        return { ok: true, messageId: result.messageId }
      }
      if (!result.retryable || attempt >= sendRetryDelays.length || stopping) {
        return { ok: false, error: result.error }
      }
      await abortableDelay(sendRetryDelays[attempt] ?? 1000, stopController.signal)
    }
  }

  async function acknowledge(
    descriptor: ConnectDescriptor,
    proof: string,
    callbackId: string,
    text: string,
  ): Promise<void> {
    try {
      await descriptor.testCard.acknowledge({
        proof,
        callbackId,
        text,
        signal: stopController.signal,
      })
    } catch (err) {
      report(err)
    }
  }

  function abortPairingPoller(session: ConnectSession): void {
    if (session.connectionId) return
    const job = pollers.get(session.botKey)
    if (job && !job.connectionId && job.pairingSessionId === session.id) job.abort.abort()
  }

  function failConnectSession(session: ConnectSession, error: ConnectErrorCode): void {
    session.code = undefined
    session.status = "failed"
    session.error = error
    pendingBots.delete(session.botKey)
    if (session.connectionId) {
      const active = activeTests.get(session.connectionId)
      if (active && active.progressId === session.id) activeTests.delete(session.connectionId)
      if (session.test && session.test.state === "waiting") {
        session.test = { ...session.test, state: "failed", error }
      }
    } else {
      abortPairingPoller(session)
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

  async function persistConnectionRecord(job: PollerJob, update: ConnectUpdate, next: ReachConnectionRecord): Promise<void> {
    if (stopping) throw new Error("cancelled")
    const index = connections.findIndex(c => c.id === next.id)
    if (index < 0) throw new Error("connection gone")
    const previous = connections[index]!
    const ids = [...(next.recentUpdateIds ?? [])]
    if (!ids.includes(update.updateId)) ids.push(update.updateId)
    const updated: ReachConnectionRecord = {
      ...next,
      cursor: update.nextCursor,
      recentUpdateIds: ids.slice(-MAX_RECENT_UPDATE_IDS),
    }
    connections[index] = updated
    try {
      await store.saveConnections(connections)
    } catch (err) {
      connections[index] = previous
      throw err
    }
    markProcessed(job, update.updateId)
    job.cursor = update.nextCursor
  }

  async function bindSession(
    job: PollerJob,
    session: ConnectSession,
    event: ConnectMessageEvent,
    update: ConnectUpdate,
  ): Promise<void> {
    session.code = undefined
    if (await store.readStaging().catch(() => ({ pending: true as const }))) {
      failConnectSession(session, "storage_cleanup_pending")
      return
    }
    if (stopping) {
      failConnectSession(session, "cancelled")
      return
    }
    const connectionId = `rc_${randomBytes(12).toString("hex")}`
    const secretRef: ReachSecretRef = reachSecretRef(session.kind, session.bot.botId)
    const createdAt = new Date(now()).toISOString()
    const staging: ReachStagingEntry = {
      connectionId,
      secretRef,
      backend: session.backendId,
      createdAt,
    }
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
      secretBackend: session.backendId,
      createdAt,
      cursor: update.nextCursor,
      recentUpdateIds: [update.updateId],
    }
    try {
      await store.writeStaging(staging)
      stagingPending = true
    } catch (err) {
      report(err)
      failConnectSession(session, "store_failed")
      return
    }
    if (stopping) {
      try {
        await store.clearStaging()
        stagingPending = false
      } catch (clearErr) {
        report(clearErr)
        stagingPending = true
      }
      failConnectSession(session, "cancelled")
      return
    }
    try {
      await boundedSecretCall(() =>
        secrets.write(secretRef, job.proof, {
          backendId: session.backendId,
          signal: stopController.signal,
        }),
      )
    } catch (err) {
      if (err instanceof StorageChangedError) {
        // Nothing was written: retire the journal without touching any backend.
        report(err)
        try {
          await store.clearStaging()
          stagingPending = false
        } catch (clearErr) {
          report(clearErr)
          stagingPending = true
        }
        failConnectSession(session, "storage_changed")
        return
      }
      report(err)
      await cleanupStagingEntry(staging)
      failConnectSession(session, "secret_write_failed")
      return
    }
    if (stopping) {
      await cleanupStagingEntry(staging)
      failConnectSession(session, "cancelled")
      return
    }
    connections.push(record)
    try {
      await store.saveConnections(connections)
    } catch (err) {
      report(err)
      connections.pop()
      await cleanupStagingEntry(staging)
      failConnectSession(session, "store_failed")
      return
    }
    try {
      await store.clearStaging()
      stagingPending = false
    } catch (err) {
      report(err)
      stagingPending = true
    }
    pendingBots.delete(session.botKey)
    job.connectionId = connectionId
    job.pairingSessionId = undefined
    job.cursor = update.nextCursor
    markProcessed(job, update.updateId)
    session.status = "paired"
    session.pairedAt = now()
    session.connectionId = connectionId
    session.expiresAt = session.pairedAt + testTtlMs

    const testId = newTestId()
    const testStartedAt = now()
    session.test = { testId, state: "waiting" }
    const sent = await sendTestCard(session.descriptor, {
      proof: job.proof,
      chatId: record.chatId,
      testId,
    })
    if (!sent.ok) {
      session.test = { testId, state: "failed", error: sent.error }
      session.status = "failed"
      session.error = sent.error
      return
    }
    const active: ActiveTest = {
      testId,
      connectionId,
      chatId: record.chatId,
      senderId: record.senderId,
      messageId: sent.messageId,
      progressId: session.id,
      startedAt: testStartedAt,
      expiresAt: testStartedAt + testTtlMs,
      answered: false,
    }
    activeTests.set(connectionId, active)
  }

  async function handlePairingUpdate(job: PollerJob, update: ConnectUpdate): Promise<void> {
    if (stopping) return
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

  async function evaluateTestCallback(
    job: PollerJob,
    conn: ReachConnectionRecord,
    event: Extract<ConnectUpdate["event"], { kind: "callback" }>,
  ): Promise<TestClickOutcome> {
    const parsed = job.descriptor.testCard.parseCallback(event.data)
    if (!parsed) return { kind: "ignore" }
    const active = activeTests.get(conn.id)
    if (!active) {
      const text = conn.lastTest?.testId === parsed.testId ? "Already answered." : "Expired or already answered."
      return { kind: "reject", text }
    }
    if (active.testId !== parsed.testId) return { kind: "reject", text: "Expired or already answered." }
    if (
      event.chatId !== conn.chatId ||
      event.senderId !== conn.senderId ||
      event.chatId !== active.chatId ||
      event.senderId !== active.senderId ||
      event.chatType !== "private" ||
      event.messageId !== active.messageId
    ) {
      return { kind: "reject", text: "Not authorised." }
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
      return { kind: "reject", text: "Expired or already answered." }
    }
    if (active.answered) return { kind: "reject", text: "Already answered." }
    return { kind: "accept", active, parsed }
  }

  async function handleUpdate(job: PollerJob, update: ConnectUpdate): Promise<void> {
    if (stopping) return
    if (job.connectionId) {
      const conn = findConnection(job.connectionId)
      if (!conn) {
        job.abort.abort()
        return
      }
      if (job.processed.has(update.updateId)) {
        await persistConnectionRecord(job, update, conn)
        return
      }
      const event = update.event
      if (event.kind === "callback") {
        const pending = job.pendingAnswer
        const outcome = pending?.updateId === update.updateId
          ? pending.outcome
          : await evaluateTestCallback(job, conn, event)
        if (outcome.kind === "accept") {
          const answeredAt = pending?.updateId === update.updateId ? pending.answeredAt : now()
          job.pendingAnswer = { updateId: update.updateId, outcome, answeredAt }
          const result: ReachTestResult = {
            testId: outcome.active.testId,
            status: "completed",
            answer: outcome.parsed.answer,
            startedAt: new Date(outcome.active.startedAt).toISOString(),
            answeredAt: new Date(answeredAt).toISOString(),
          }
          // Persist the answer and the cursor together before publishing the
          // success or acknowledging the click. A failed save leaves the update
          // unprocessed so the next poll retries it.
          await persistConnectionRecord(job, update, { ...conn, lastTest: result })
          delete job.pendingAnswer
          if (activeTests.get(conn.id) === outcome.active) activeTests.delete(conn.id)
          const session = sessions.get(outcome.active.progressId)
          if (session?.type === "connect") {
            session.status = "completed"
            session.test = {
              testId: outcome.active.testId,
              state: "answered",
              answer: outcome.parsed.answer,
              answeredAt,
            }
          } else if (session?.type === "test") {
            session.status = "completed"
            session.answer = outcome.parsed.answer
            session.answeredAt = answeredAt
          }
          await acknowledge(job.descriptor, job.proof, event.callbackId, "Test recorded.")
          return
        }
        if (outcome.kind === "reject") {
          await persistConnectionRecord(job, update, conn)
          await acknowledge(job.descriptor, job.proof, event.callbackId, outcome.text)
          return
        }
      }
      markProcessed(job, update.updateId)
      await persistConnectionRecord(job, update, conn)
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
    while (!stopping && !job.abort.signal.aborted) {
      let expire = false
      await serialize(() => {
        if (stopping) return
        if (!job.connectionId && job.pairingSessionId) {
          const session = sessions.get(job.pairingSessionId)
          if (session?.type === "connect" && session.status === "waiting_for_code" && now() >= session.expiresAt) {
            failConnectSession(session, "expired")
            expire = true
          }
        }
      })
      if (expire || stopping || job.abort.signal.aborted) break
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
        if (stopping || job.abort.signal.aborted) break
        report(err)
        result = { ok: false, error: "network_error", retryable: true }
      }
      if (stopping || job.abort.signal.aborted) break
      if (result.ok) {
        backoffIndex = 0
        if (job.cursor === undefined && result.cursor !== undefined) job.cursor = result.cursor
        for (const update of result.updates) {
          if (stopping || job.abort.signal.aborted) break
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
        await abortableDelay(delay, stopController.signal)
      }
    }
  }

  async function connect(input: {
    kind: string
    proof: string
    acceptPlaintextStorage?: boolean
  }): Promise<ReachConnectStartResult> {
    const readyResult = await ensureReady()
    if (!readyResult.ok) return readyResult
    if (stopping) return { ok: false, error: "cancelled" }
    const descriptor = descriptorMap.get(input.kind)
    if (!descriptor) return { ok: false, error: "unknown_kind" }
    if (descriptor.contract !== CONNECT_CONTRACT_VERSION) return { ok: false, error: "internal_error" }
    const proof = input.proof
    let backend: Awaited<ReturnType<ReachSecretStore["backend"]>>
    try {
      backend = await boundedSecretCall(() => secrets.backend())
    } catch (err) {
      report(err)
      return { ok: false, error: "storage_unsupported" }
    }
    if (backend.id === "unsupported") return { ok: false, error: "storage_unsupported" }
    if (!backend.osEncrypted && input.acceptPlaintextStorage !== true) {
      return { ok: false, error: "plaintext_storage_required" }
    }
    if (!(await serialize(() => settleStagingLocked()))) {
      return { ok: false, error: "storage_cleanup_pending" }
    }
    if (stopping) return { ok: false, error: "cancelled" }

    let verification: ConnectVerifyResult
    for (let attempt = 0; ; attempt++) {
      if (stopping) return { ok: false, error: "cancelled" }
      try {
        verification = await descriptor.verify(proof, { signal: stopController.signal })
      } catch (err) {
        if (stopping) return { ok: false, error: "cancelled" }
        report(err)
        verification = { ok: false, error: "network_error", retryable: true }
      }
      if (stopping) return { ok: false, error: "cancelled" }
      if (verification.ok) break
      if (!verification.retryable || attempt >= verifyRetryDelays.length) {
        return { ok: false, error: verification.error }
      }
      await abortableDelay(verifyRetryDelays[attempt] ?? 1000, stopController.signal)
    }
    const identity = verification.identity
    const botKey = `${input.kind}:${identity.botId}`

    return serialize(async () => {
      if (stopping) return { ok: false as const, error: "cancelled" as const }
      if (!(await settleStagingLocked())) {
        return { ok: false as const, error: "storage_cleanup_pending" as const }
      }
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
        bot: identity,
        botKey,
        backendId: backend.id,
        code,
        createdAt,
        expiresAt,
        status: "waiting_for_code",
        attempts: 0,
      }
      sessions.set(id, session)
      pruneSessions()
      spawnPoller({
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
    const match = /^([0-9a-f]{8})\.[0-9a-f]{24}$/.exec(id)
    if (!match) return undefined
    if (match[1] !== generation) return daemonRestartedProgress(id)
    const readyResult = await ensureReady()
    if (!readyResult.ok) return undefined
    return serialize(() => {
      if (stopping) return undefined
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
    const readyResult = await ensureReady()
    if (!readyResult.ok) {
      if (readyResult.error === "store_locked") throw new ReachStoreLockedError(undefined, readyResult.message)
      throw new Error(readyResult.error)
    }
    let backend: { id: string; label: string; osEncrypted: boolean }
    try {
      backend = await boundedSecretCall(() => secrets.backend())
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
        const read = await readSecret(conn.secretRef, conn.secretBackend)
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
    const readyResult = await ensureReady()
    if (!readyResult.ok) return readyResult
    if (stopping) return { ok: false, error: "cancelled" }
    return serialize(async () => {
      if (stopping) return { ok: false as const, error: "cancelled" as const }
      const conn = findConnection(connectionId)
      if (!conn) return { ok: false as const, error: "not_found" as const }
      const descriptor = descriptorMap.get(conn.kind)
      if (!descriptor || descriptor.contract !== CONNECT_CONTRACT_VERSION) {
        return { ok: false as const, error: "internal_error" as const }
      }
      const read = await readSecret(conn.secretRef, conn.secretBackend)
      if (stopping) return { ok: false as const, error: "cancelled" as const }
      if (!read.ok) return { ok: false as const, error: read.error }
      const testId = newTestId()
      const sent = await sendTestCard(descriptor, { proof: read.value, chatId: conn.chatId, testId })
      if (stopping) return { ok: false as const, error: "cancelled" as const }
      if (!sent.ok) return { ok: false as const, error: sent.error }

      const id = newProgressId()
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
      pruneSessions()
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
      activeTests.set(conn.id, {
        testId,
        connectionId: conn.id,
        chatId: conn.chatId,
        senderId: conn.senderId,
        messageId: sent.messageId,
        progressId: id,
        startedAt: createdAt,
        expiresAt,
        answered: false,
      })
      return { ok: true as const, id, connectionId: conn.id, kind: conn.kind, expiresAt: new Date(expiresAt).toISOString() }
    })
  }

  function stop(): Promise<void> {
    if (stopPromise) return stopPromise
    stopping = true
    stopController.abort()
    for (const job of pollers.values()) job.abort.abort()
    stopPromise = (async () => {
      const jobs = [...pollers.values()]
      const mutations = chain
      // Let in-flight writes settle before releasing, even after stop returns.
      const release = lockHeld
        ? mutations.then(releaseStoreLock).catch(err => {
            report(err)
            stopPromise = undefined
          })
        : undefined
      const drain = Promise.allSettled([
        ...jobs.map(job => job.done),
        release ?? mutations,
      ])
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          drain,
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, stopWaitMs)
            timer.unref?.()
          }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
      for (const job of jobs) job.proof = ""
      pollers.clear()
      activeTests.clear()
      for (const conn of connections) {
        receptions.set(conn.id, { state: "stopped" })
      }
    })()
    return stopPromise
  }

  return {
    generation,
    start: async () => {
      await ensureStarted()
    },
    stop,
    connect,
    getProgress,
    listConnections,
    startTest,
  }
}
