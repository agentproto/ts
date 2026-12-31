/**
 * Device registry — a read view over `PairingRegistry` (+, when wired,
 * `HostRegistry`) that presents each pairing/host as a "device" (DEVICES-PLAN
 * PR-A, hosts added PR-C). A paired CLIENT (today's `pair_offer`/`pair
 * accept`) gets `role: "client"`; a registered HOST (`pair offer --host` +
 * `devices add`, host-registry.ts) gets `role: "host"`.
 *
 * This is deliberately a thin computed view, not a second store: renaming
 * and revoking a client device mutate the same `pairings.json`
 * `PairingRegistry` already owns; a host device mutates the same
 * `hosts.json` `HostRegistry` — so `pair_*`/`/pairings` and
 * `device_*`/`/devices` are two surfaces over the same two sources of truth.
 */

import type { PairingRegistry, PairingRecord } from "./pairing-registry.js"
import type { AccessDeviceInfo, DeviceAccessStore, DeviceGrant } from "./access.js"
import { parseHostGrantStatus, type HostGrantStatus } from "./host-grant.js"
import { isSessionsPath, type HostRegistry, type HostRecord, type ForwardHttpRequest, type ForwardHttpResponse } from "../host-registry.js"

export type DeviceRole = "client" | "host"
export type DeviceKind = "browser" | "cli" | "daemon" | "app"

export interface Device {
  /** Current session permissions reported by the host. Null when unavailable. */
  hostGrant?: HostGrantStatus | null
  fingerprint: string
  name: string
  role: DeviceRole
  kind: DeviceKind
  rendezvous: string
  createdAt: string
  lastSeen: string
  /** A channel (offer or reconnect) is served for this device right now
   *  (client), or for a host: a forward/snapshot is in flight or one reached
   *  it within the online grace window (a background poll keeps that fresh
   *  for joined hosts) — see host-registry.ts's "Online tracking". */
  online: boolean
  /** A pair/v1 pairing: listed and revocable, but can't connect until
   *  re-paired — see `PairingRecord.legacy`. */
  legacy?: true
  /** An app-scoped device (HTTP binding, `device-access.ts`): what it may open.
   *  `fingerprint` carries its id (`dev_…`); `kind` is `"app"`. */
  grant?: DeviceGrant
  /** Platform the device reported when it asked for access (`android`, …). */
  platform?: string
  /** Set when this device's pairing/host record was granted under a
   *  HOST-scoped offer (`agentproto pair offer --host`) — see
   *  offer-url.ts's "Offer scope". Surfaced from either side of a pairing so
   *  a user can see, from EITHER daemon, which of their pairings/hosts grant
   *  host control. */
  scope?: "host"
  /** Self-reported by a host at join time (SANDBOX-VISIBILITY-JOIN) — see
   *  `HostRecord.provider`/`sandboxId`/`labels`. Absent for a client device. */
  provider?: string
  sandboxId?: string
  labels?: Record<string, string>
  /** Host only: when this daemon last tried to reach it, and why the most
   *  recent attempt failed (absent when the last attempt succeeded). */
  lastProbeAt?: string
  lastError?: string
  /** Host only: a join-added (CI) host that is gone — said goodbye or was
   *  unreachable past the TTL. Hidden from `list()` unless `includeEnded`. */
  ended?: true
  endedAt?: string
  /** Host only: a manually added host unreachable past the TTL. Still listed,
   *  never auto-deleted. */
  stale?: true
}

export interface ListDevicesOptions {
  /** Ask online hosts for their current session permissions. */
  includeHostGrantStatus?: boolean
  /** Include ended (gone) join-added hosts, which `list()` hides by default. */
  includeEnded?: boolean
}

export interface DeviceRegistry {
  /** Every known device, minus ended join-added hosts unless
   *  `includeEnded`. Read-only. */
  list(opts?: ListDevicesOptions): Promise<Device[]>
  /** Rename a device (fingerprint or current name) to a new label. Tries the
   *  pairing registry first, then the host registry. Returns false when
   *  nothing matched. */
  rename(idOrName: string, newName: string): Promise<boolean>
  /** Drop a device by fingerprint or name — same effect as `pair revoke` for
   *  a client device, `devices revoke`-of-a-host for a host device. Tries
   *  the pairing registry first, then the host registry. Returns false when
   *  nothing matched. */
  revoke(idOrName: string): Promise<boolean>
  /** Register a host from an offer URL (delegates to `HostRegistry.add`).
   *  Rejects if no `HostRegistry` was wired into this device registry. */
  add(offerUrl: string, name?: string): Promise<{ fingerprint: string; name: string; rendezvousUrl: string }>
  /**
   * Forward one HTTP request to a HOST device on demand (delegates to
   * `HostRegistry.forwardHttp`) — the basis for `device_sessions`. Rejects
   * if no `HostRegistry` was wired, or if `idOrName` doesn't match a host.
   *
   * For a GET `/sessions*` request specifically (SANDBOX-VISIBILITY-JOIN
   * #3): if the live forward fails (most commonly the host is offline —
   * an ephemeral CI box's ~3min lifetime is well within normal
   * `device_sessions` polling cadence), falls back to
   * `HostRegistry.getSessionsSnapshot` — the last successful response for
   * that EXACT path, `stale: true`, with a `capturedAt` timestamp — instead
   * of throwing. Still throws if there's no snapshot to fall back to, or
   * for any other path (exec, device-inference, …), where serving stale
   * data silently would be actively wrong.
   */
  forwardHttp(idOrName: string, req: ForwardHttpRequest): Promise<ForwardHttpResponse>
}

/**
 * Best-effort device kind from the client's self-reported name. No wire
 * field carries a real client-kind hint yet — pair/v2's `clientName` is the
 * only signal the handshake exchanges — but both shipped clients default
 * that name to a recognisable shape: `browser@<host>` (or bare `browser`)
 * for the web pair page (`pairing/src/pair.ts`), `<user>@<host>` for the
 * CLI (`cli/src/util/pair-transport.ts`). A user-supplied `--name` overrides
 * the default and loses the signal — acceptable for a hint, not an identity.
 */
function inferKind(name: string): DeviceKind {
  return /^browser(@|$)/i.test(name) ? "browser" : "cli"
}

function toDevice(record: PairingRecord, online: boolean): Device {
  return {
    fingerprint: record.fingerprint,
    name: record.name,
    role: "client",
    kind: inferKind(record.name),
    rendezvous: record.rendezvousUrl,
    createdAt: record.createdAt,
    lastSeen: record.lastSeen,
    online,
    ...(record.legacy ? { legacy: true } : {}),
    ...(record.scope ? { scope: record.scope } : {}),
  }
}

/** A registered host is always `kind: "daemon"` — the other side of a
 *  reverse pairing is, by construction, an agentproto daemon (never a
 *  browser). A host is always `scope: "host"` by construction: `add()`
 *  refuses anything else. */
function toHostDevice(record: HostRecord, online: boolean): Device {
  return {
    fingerprint: record.fingerprint,
    name: record.name,
    role: "host",
    kind: "daemon",
    rendezvous: record.rendezvousUrl,
    createdAt: record.createdAt,
    lastSeen: record.lastSeen,
    online,
    ...(record.legacy ? { legacy: true } : {}),
    scope: "host",
    ...(record.provider ? { provider: record.provider } : {}),
    ...(record.sandboxId ? { sandboxId: record.sandboxId } : {}),
    ...(record.labels ? { labels: record.labels } : {}),
    ...(record.lastProbeAt ? { lastProbeAt: record.lastProbeAt } : {}),
    ...(record.lastError ? { lastError: record.lastError } : {}),
    ...(record.ended ? { ended: true as const, ...(record.endedAt ? { endedAt: record.endedAt } : {}) } : {}),
    ...(record.stale ? { stale: true as const } : {}),
  }
}

/** An app-scoped device is a client device like a pairing: same list, same rename, same revoke. */
function toAccessDevice(d: AccessDeviceInfo): Device {
  return {
    fingerprint: d.id,
    name: d.name,
    role: "client",
    kind: "app",
    rendezvous: "",
    createdAt: d.createdAt,
    lastSeen: d.lastUsedAt ?? d.createdAt,
    online: false,
    grant: d.grant,
    platform: d.platform,
  }
}

export function createDeviceRegistry(
  pairing: PairingRegistry,
  hosts?: HostRegistry,
  access?: Pick<DeviceAccessStore, "list" | "rename" | "revoke">,
  readLocalHostGrantStatus?: (fingerprint: string) => Promise<HostGrantStatus>,
): DeviceRegistry {
  return {
    async list(opts) {
      const records = await pairing.list()
      const devices = records.map(r => toDevice(r, pairing.isOnline(r.fingerprint)))
      if (opts?.includeHostGrantStatus && readLocalHostGrantStatus) {
        await Promise.all(devices.filter(device => device.scope === "host").map(async device => {
          device.hostGrant = await readLocalHostGrantStatus(device.fingerprint).catch(() => null)
        }))
      }
      if (access) devices.push(...access.list().map(toAccessDevice))
      if (hosts) {
        const hostRecords = await hosts.list()
        const remote = hostRecords
            .filter(r => opts?.includeEnded || !r.ended)
            .map(r => toHostDevice(r, hosts.isOnline(r.fingerprint)))
        if (opts?.includeHostGrantStatus && readLocalHostGrantStatus) {
          for (const device of remote) device.hostGrant = null
          const online = remote.filter(device => device.online)
          for (let offset = 0; offset < online.length; offset += 4) {
            await Promise.all(online.slice(offset, offset + 4).map(async device => {
              const status = await hosts.forwardHttp(device.fingerprint, { method: "GET", path: "/device-spawn/status" }).catch(() => undefined)
              if (status?.status === 200) device.hostGrant = parseHostGrantStatus(status.body) ?? null
            }))
          }
        }
        devices.push(...remote)
      }
      return devices
    },
    async rename(idOrName, newName) {
      if (await pairing.rename(idOrName, newName)) return true
      if (access?.rename(idOrName, newName)) return true
      if (hosts) return hosts.rename(idOrName, newName)
      return false
    },
    async revoke(idOrName) {
      if (await pairing.revoke(idOrName)) return true
      if (access?.revoke(idOrName)) return true
      if (hosts) return hosts.revoke(idOrName)
      return false
    },
    async add(offerUrl, name) {
      if (!hosts) {
        throw new Error(
          "this daemon has no host registry wired — devices add is unavailable (internal " +
            "configuration issue, not a user error)",
        )
      }
      return hosts.add(offerUrl, name)
    },
    async forwardHttp(idOrName, req) {
      if (!hosts) {
        throw new Error(
          "this daemon has no host registry wired — device sessions is unavailable (internal " +
            "configuration issue, not a user error)",
        )
      }
      try {
        return await hosts.forwardHttp(idOrName, req)
      } catch (err) {
        if (req.method !== "GET" || !isSessionsPath(req.path)) throw err
        const snapshot = hosts.getSessionsSnapshot(idOrName, req.path)
        if (!snapshot) throw err
        return snapshot
      }
    },
  }
}

// ── device prompt (BOOTSTRAP P4 item 1; P7a id-mapping) ──────────

/** The host-side route `promptHostSession` forwards to — served by the HOST
 *  daemon's `/device-prompt/:sessionId` (http-server.ts), gated by the same
 *  host-scoped-pairing + `deviceSpawnAllow` two-gate as `/device-spawn/*`. */
export const DEVICE_PROMPT_PATH_PREFIX = "/device-prompt"

export interface PromptHostSessionInput {
  /**
   * The turn to deliver — same shapes local `agent_prompt` accepts: a
   * non-empty string, a content block object, or a non-empty array of
   * content blocks. Validated here (never forwarded ill-formed).
   */
  prompt: unknown
  /** When the host session is mid-turn, redirect instead of queueing
   *  (mirrors local `agent_prompt`'s `interrupt`). Default false. */
  interrupt?: boolean
  /** With a mid-turn session, jump the FRONT of the FIFO instead of the
   *  back (mirrors local `agent_prompt`'s `force`). Default false. */
  force?: boolean
  /** Block until the prompted turn drains (the session goes idle with an
   *  empty queue) instead of fire-and-forget. Default false. */
  wait?: boolean
  /** Poll cadence while `wait`ing, ms — clamped to [10, 10_000], default
   *  1_000. Each poll is a fresh E2E dial to the host, so don't set this
   *  low in production; the clamp floor exists for tests. */
  pollMs?: number
  /** Give up `wait`ing after this long (ms). 0 (default) = wait forever. */
  maxWaitMs?: number
  /** Injectable delay for tests. Default a real setTimeout sleep. */
  sleep?: (ms: number) => Promise<void>
  /** Ends the `wait` poll at once (the sleep included) when it fires. Read only after the prompt was
   *  sent: the remote turn is not stopped, only this side stops watching it. */
  signal?: AbortSignal
}

export interface PromptHostSessionResult {
  ok: boolean
  /** The enqueue landed in the host session's FIFO (it was mid-turn) —
   *  present on the fire-and-forget arm only. */
  pending?: boolean
  queueId?: string
  queuePosition?: number
  /** Present on the `wait` arm: how long the turn took to drain. */
  waitedMs?: number
  /** The host's HTTP status, when the enqueue itself failed. */
  status?: number
  message?: string
  /** The `wait` was ended by the abort signal. The prompt was sent and the remote turn goes on. */
  aborted?: boolean
}

/** Is `prompt` one of the shapes local `agent_prompt` accepts? Kept in sync
 *  with `POST /sessions/:id/prompt`'s own validation (http-server.ts). */
function isValidPrompt(prompt: unknown): boolean {
  if (typeof prompt === "string") return prompt.length > 0
  if (Array.isArray(prompt)) {
    return prompt.length > 0 && prompt.every(b => b !== null && typeof b === "object")
  }
  return prompt !== null && typeof prompt === "object"
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener("abort", done, { once: true })
  })
}

/** Result of a `wait` ended by the signal: says the remote turn was NOT stopped. */
function waitAborted(waitedMs: number, target: string, sessionId: string): PromptHostSessionResult {
  return {
    ok: false,
    aborted: true,
    waitedMs,
    message:
      `stopped waiting after ${waitedMs}ms: the prompt was already sent and the turn of session ${sessionId} ` +
      `on host ${target} goes on there (this does not stop it)`,
  }
}

/** A forwarded non-2xx body is the host's JSON error envelope when it is one
 *  — surface its human `message`, not the raw envelope string. */
function httpErrorMessage(body: Uint8Array): string {
  const raw = Buffer.from(body).toString("utf8")
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === "object" && typeof (parsed as { message?: unknown })["message"] === "string") {
      return (parsed as { message: string })["message"]
    }
  } catch {
    /* not JSON — raw body is the message */
  }
  return raw
}

/**
 * Prompt a HOST device's session — the write counterpart of `device_sessions`
 * (BOOTSTRAP P4 item 1). Forwards `POST /device-prompt/:sessionId` over the
 * host's E2E channel (`HostRegistry.forwardHttp`, the same dial the read
 * verbs use); the host daemon, if it has opted in (`deviceSpawnAllow`) and
 * the pairing is host-scoped, calls its own `POST
 * /sessions/:id/prompt` — queueing rules identical to a local prompt.
 *
 * Fire-and-forget by default (the enqueue's 202 comes straight back);
 * `wait: true` then polls the host's `GET /sessions/:id` until the session
 * is idle with an empty queue (or dies, or `maxWaitMs` elapses). Never
 * silently serves stale data — a failed forward throws, there is no
 * snapshot fallback for a write.
 */
export async function promptHostSession(
  hosts: HostRegistry | undefined,
  target: string,
  sessionId: string,
  input: PromptHostSessionInput,
): Promise<PromptHostSessionResult> {
  if (!hosts) {
    throw new Error(
      "this daemon has no host registry wired — device prompt is unavailable (internal " +
        "configuration issue, not a user error)",
    )
  }
  if (!isValidPrompt(input.prompt)) {
    return {
      ok: false,
      message:
        "`prompt` must be a non-empty string, a content block object, or an array of content blocks.",
    }
  }

  const pollMs = Math.min(Math.max(input.pollMs ?? 1_000, 10), 10_000)
  const { signal } = input
  const delay = input.sleep ?? ((ms: number) => sleep(ms, signal))

  const enqueueBody: Record<string, unknown> = { prompt: input.prompt, queue: true }
  if (input.interrupt) enqueueBody.interrupt = true
  if (input.force) enqueueBody.force = true

  const startedAt = Date.now()
  let enqueueRes: ForwardHttpResponse
  try {
    enqueueRes = await hosts.forwardHttp(target, {
      method: "POST",
      path: `${DEVICE_PROMPT_PATH_PREFIX}/${encodeURIComponent(sessionId)}?wait=false`,
      headers: { "content-type": "application/json" },
      body: new Uint8Array(Buffer.from(JSON.stringify(enqueueBody), "utf8")),
    })
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
  if (enqueueRes.status < 200 || enqueueRes.status >= 300) {
    return { ok: false, status: enqueueRes.status, message: httpErrorMessage(enqueueRes.body) }
  }

  let enqueueParsed: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(Buffer.from(enqueueRes.body).toString("utf8"))
    if (parsed !== null && typeof parsed === "object") enqueueParsed = parsed as Record<string, unknown>
  } catch {
    /* the host's 202 body is informational only */
  }

  if (!input.wait) {
    const pending = enqueueParsed["pending"] === true
    return {
      ok: true,
      ...(pending
        ? {
            pending: true,
            ...(typeof enqueueParsed["queueId"] === "string" ? { queueId: enqueueParsed["queueId"] } : {}),
            ...(typeof enqueueParsed["queuePosition"] === "number"
              ? { queuePosition: enqueueParsed["queuePosition"] }
              : {}),
          }
        : {}),
    }
  }

  // `wait` arm: poll the host's own session descriptor until the turn the
  // prompt joined drains. An idle session dispatched the prompt immediately,
  // so the very first poll can already see it busy or done.
  for (;;) {
    if (signal?.aborted) return waitAborted(Date.now() - startedAt, target, sessionId)
    await delay(pollMs)
    const waitedMs = Date.now() - startedAt
    if (signal?.aborted) return waitAborted(waitedMs, target, sessionId)
    let descRes: ForwardHttpResponse
    try {
      descRes = await hosts.forwardHttp(target, {
        method: "GET",
        path: `/sessions/${encodeURIComponent(sessionId)}`,
      })
    } catch (err) {
      if (signal?.aborted) return waitAborted(waitedMs, target, sessionId)
      return { ok: false, waitedMs, message: err instanceof Error ? err.message : String(err) }
    }
    if (signal?.aborted) return waitAborted(Date.now() - startedAt, target, sessionId)
    if (descRes.status === 404) {
      return { ok: false, waitedMs, status: 404, message: `session ${sessionId} not found on host ${target}` }
    }
    if (descRes.status < 200 || descRes.status >= 300) {
      return { ok: false, waitedMs, status: descRes.status, message: httpErrorMessage(descRes.body) }
    }
    let descriptor: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(Buffer.from(descRes.body).toString("utf8"))
      if (parsed !== null && typeof parsed === "object") descriptor = parsed as Record<string, unknown>
    } catch {
      return { ok: false, waitedMs, status: descRes.status, message: "host returned a non-JSON session descriptor" }
    }
    if (descriptor["alive"] === false) {
      return { ok: false, waitedMs, message: `session ${sessionId} ended while waiting for its turn to drain` }
    }
    const queue = Array.isArray(descriptor["promptQueue"]) ? (descriptor["promptQueue"] as unknown[]) : []
    if (descriptor["busy"] !== true && queue.length === 0) {
      return { ok: true, waitedMs }
    }
    if (input.maxWaitMs !== undefined && input.maxWaitMs > 0 && waitedMs >= input.maxWaitMs) {
      return { ok: false, waitedMs, message: `timed out after ${waitedMs}ms waiting for the turn to drain` }
    }
  }
}

// ── controller id → host id resolution (BOOTSTRAP P7a / #1637) ───────────

/** A narrow slice of the sessions registry `promptDeviceSession` needs —
 *  kept minimal so tests stub one function. */
export interface DevicePromptSessionsLike {
  findByIdOrName(idOrName: string): { id: string; hostSessionId?: string; hostFingerprint?: string } | undefined
}

/** Is this failure the "the given session id doesn't exist on the host"
 *  shape — the only case P7a's controller-id resolution may rescue? A
 *  `no session "<id>"` envelope (the host's `enqueuePrompt` 404, the shape
 *  behind the field finding's `{"ok":false,"status":404,…}`) is the match;
 *  ANY other failure (pairing gate, wait arm, prompt validation) must pass
 *  through untouched rather than get masked by a mapping retry. */
export function isNoSessionPromptFailure(result: PromptHostSessionResult): boolean {
  if (result.ok) return false
  if (result.status === 404) return true
  return typeof result.message === "string" && /no session/i.test(result.message)
}

/** The controller→host mapping for one id, resolved against the LOCAL
 *  registry — dial-free. Answers `kind: "controller"` only when a local
 *  descriptor with that controller id carries BOTH `hostSessionId` AND a
 *  device identity whose fingerprint-or-name belongs to the SAME target
 *  device (exact-string when no `hosts` registry is wired — the raw
 *  `device:<…>` target round-tripped; fingerprint-vs-name reversed against
 *  the host records otherwise). Resolution order at the call site stays
 *  (a) exact host-id first (promoted by the direct-attempt 404),
 *  (b) this mapping second. */
export async function resolveDevicePromptMapping(
  sessions: DevicePromptSessionsLike | undefined,
  hosts: HostRegistry | undefined,
  sessionId: string,
  target: string,
): Promise<{ kind: "controller"; hostSessionId: string } | { kind: "none" }> {
  if (!sessions) return { kind: "none" }
  const desc = sessions.findByIdOrName(sessionId)
  if (
    !desc ||
    desc.hostSessionId === undefined ||
    desc.hostSessionId.length === 0 ||
    !desc.hostFingerprint
  ) {
    return { kind: "none" }
  }
  const targetId = await deviceTargetFingerprint(hosts, target)
  if (desc.hostFingerprint !== target && desc.hostFingerprint !== targetId) {
    return { kind: "none" }
  }
  return { kind: "controller", hostSessionId: desc.hostSessionId }
}

/** The target's canonical fingerprint, when a host records list can
 *  reverse it (a `device:<name>` target); the raw target otherwise. */
async function deviceTargetFingerprint(
  hosts: HostRegistry | undefined,
  target: string,
): Promise<string | undefined> {
  if (!hosts) return undefined
  try {
    const known = (await hosts.list()).find(
      h => h.fingerprint === target || h.name === target,
    )
    return known?.fingerprint
  } catch {
    return undefined
  }
}

/**
 * `device_prompt` with P7a id resolution (#1637). Resolution order:
 *
 *   (a) exact host session id match — the current behavior, tried FIRST,
 *       exactly as `promptHostSession` always has;
 *   (b) controller-id → host-id via the local registry: when (a) fails
 *       with a no-session failure AND a local device descriptor maps the
 *       given id (`hostSessionId` stamped at device spawn), retry once
 *       against the mapped host id.
 *
 * Any other failure passes through untouched — the mapping must never mask
 * a pairing gate, a prompt-validation rejection, or a wait-arm error. When
 * both fail, the error names the host and the mapping so the operator
 * knows both halves were checked.
 */
export async function promptDeviceSession(
  hosts: HostRegistry | undefined,
  sessions: DevicePromptSessionsLike | undefined,
  target: string,
  sessionId: string,
  input: PromptHostSessionInput,
): Promise<PromptHostSessionResult> {
  const direct = await promptHostSession(hosts, target, sessionId, input)
  if (direct.ok || !isNoSessionPromptFailure(direct)) {
    return direct
  }
  const mapping = await resolveDevicePromptMapping(sessions, hosts, sessionId, target)
  if (mapping.kind !== "controller" || mapping.hostSessionId === sessionId) {
    return {
      ...direct,
      // Both halves already checked at the "no mapping" branch: the direct
      // dial and the dial-free resolution. Frame it actionably.
      ...(isNoSessionPromptFailure(direct)
        ? { message: `no session "${sessionId}" on host ${target} and no controller descriptor maps it` }
        : {}),
    }
  }
  // A cancel during the controller-id lookup: the first attempt sent nothing, so send nothing now.
  if (input.signal?.aborted) {
    return {
      ok: false,
      aborted: true,
      message: `cancelled before the prompt was sent to session ${mapping.hostSessionId} on host ${target}: the prompt was not sent`,
    }
  }
  const mapped = await promptHostSession(
    hosts,
    target,
    mapping.hostSessionId,
    input,
  )
  if (mapped.ok) return mapped
  return {
    ...mapped,
    // Both halves failed — make the error say so. When the mapped attempt
    // ALSO reads as "no such session", substitute the actionable
    // no-session envelope; any other mapped failure (gate, transient)
    // keeps its own message.
    ...(isNoSessionPromptFailure(mapped)
      ? { message: `no session "${sessionId}" on host ${target} and no controller descriptor maps it` }
      : {}),
  }
}
