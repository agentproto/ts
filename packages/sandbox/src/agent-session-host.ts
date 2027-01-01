import type { SandboxEgressCredentials } from "./egress-credentials.js"

/**
 * AIP-36 sandbox-backed `AgentSessionHost`.
 *
 * The seam an `AgentStep` binds against (`AgentSessionHost`,
 * `@agentproto/workflow-runtime`) is already satisfiable by a *remote*
 * daemon via `connectDaemonAgentSessionHost` (`@agentproto/worktree`) —
 * it just needs a reachable MCP URL. So running a coding-agent step
 * inside a sandbox is: boot a provider-specific box that exposes an
 * agentproto daemon's MCP endpoint as a URL, then hand that URL to the
 * daemon host unchanged. No new session-host implementation, no
 * bespoke spawn/prompt plumbing — this module only wires secrets → env
 * → `provider.boot` → `connectDaemonAgentSessionHost`.
 */

import { assertSafeSecretValue, type SecretResolver } from "@agentproto/secrets/exposure"
import { connectDaemonAgentSessionHost, type DaemonAgentSessionHost } from "@agentproto/worktree"
import type { SandboxHandle } from "./types.js"

/** AIP-36 sandbox manifest handle — provider id, config, env passthrough, limits. */
export type SandboxSpec = SandboxHandle

/**
 * Thrown when the box booted (or reconnected to) but the daemon MCP
 * connection on top of it failed. The box itself already existed at that
 * point, so `createSandboxAgentSessionHost` reaped it (paused when it was a
 * reconnect and the provider supports it, killed otherwise) before throwing — `cleanedUp`
 * records which. Callers use this to stamp the sandbox ledger instead of
 * leaving a live box with no owner.
 */
export class SandboxHostBootFailedError extends Error {
  readonly sandboxId: string
  /** What the cleanup did to the box: "paused", "stopped", or "failed"
   *  when the provider call itself failed (box may still be running). */
  readonly cleanedUp: "paused" | "stopped" | "failed"
  /** Concrete provider that owned the box, when the boot came through a
   *  composite provider (`auto`). Absent for a single-provider boot, where
   *  the caller's requested slug already IS the provider. */
  readonly provider?: string

  constructor(
    message: string,
    info: { sandboxId: string; cleanedUp: "paused" | "stopped" | "failed"; provider?: string },
  ) {
    super(message)
    this.name = "SandboxHostBootFailedError"
    this.sandboxId = info.sandboxId
    this.cleanedUp = info.cleanedUp
    if (info.provider !== undefined) this.provider = info.provider
  }
}

/**
 * Thrown when a caller requests port exposure on a `BootedSandbox` whose
 * provider does not support it — i.e. the sandbox handle has no `expose()`
 * method. Callers should check for `expose` before calling it, or catch
 * this error and fall back gracefully.
 */
export class SandboxPortExposureUnsupportedError extends Error {
  constructor(message?: string) {
    super(message ?? "This sandbox provider does not support port exposure.")
    this.name = "SandboxPortExposureUnsupportedError"
  }
}

/**
 * How a composite provider (e.g. `auto`) chose the concrete backend for one
 * boot. `requested` is the slug the caller asked for, `provider` the one that
 * actually produced the box; `from` names the provider a fallback moved away
 * from (when there was one), and `reason` is a short, secret-free explanation.
 */
export interface SandboxProviderChoice {
  /** Slug the caller requested (e.g. `"auto"`). */
  requested: string
  /** Concrete provider that actually produced the box. */
  provider: string
  /** Provider a fallback moved away from, when the choice was not the first
   *  candidate (e.g. `"computer"` on an overflow to e2b). */
  from?: string
  /** Short, secret-free explanation for the choice. */
  reason?: string
  /** ISO instant the choice was made. */
  at: string
}

/** What a `SandboxProvider` hands back once the box is up and reachable. */
export interface BootedSandbox {
  /** The booted agentproto daemon's MCP endpoint, reachable from this process. */
  mcpUrl: string
  /** Provider-assigned sandbox id, for logging / lookup. */
  sandboxId: string
  /** Concrete provider that produced this box, for a composite provider
   *  (`auto`). Absent for a single-provider boot, where the caller's own
   *  requested slug already IS the provider. */
  provider?: string
  /** How a composite provider chose this backend. Absent for a
   *  single-provider boot. */
  choice?: SandboxProviderChoice
  /** The egress address the provider brokered for this box, when it supports
   *  selecting one (AIP-36 `network.egressIp` / provider config `egressIp`).
   *  `null` means the controller explicitly reports no dedicated address
   *  (for example `"shared"`); absent means the provider/controller has no
   *  egress-IP concept. Optional so existing providers are unaffected. */
  egressIp?: { id: string; publicIp: string } | null
  /** Opaque secret gating `mcpUrl`. Present either when `opts.expose ===
   *  "private"` was honoured (see `SandboxBootOpts.expose`), OR when the
   *  provider's own daemon is gated unconditionally regardless of `expose`
   *  (e.g. `computer`, whose in-box daemon always requires its own
   *  per-box bearer because the controller's port publish / daemon-proxy
   *  route is never a loopback hop inside the guest). Absent for the
   *  default public-exposure path on providers that don't gate it, and for
   *  providers/paths that can't gate the port at all — a caller that needs
   *  a gated URL (e.g. `attachSandbox`) MUST treat a missing token as "not
   *  gated", not as "no auth needed". The token is the raw secret; how a
   *  client must PRESENT it (bearer header, cookie, …) is provider-specific
   *  — see `authHeaders`. NEVER a tenant-wide or provider-infrastructure
   *  credential: a provider that needs one of those to reach the box (e.g.
   *  through an authenticated proxy route) MUST keep it internal and
   *  inject it only on its own outgoing requests, never here — this field
   *  is handed to callers and may be persisted (session descriptor,
   *  `buildMcpConfigSnippet`'s paste-ready `.mcp.json`). */
  token?: string
  /** Exact HTTP header(s) a client must send to authenticate against the
   *  gated `mcpUrl` — the provider's own answer to "how do I present the
   *  token". Box, for instance, gates its private hostname with a
   *  `Cookie: _port_auth=<token>` (verified live: bearer/query are ignored,
   *  the port edge only honours the cookie), so it returns that here rather
   *  than leaving the caller to guess a scheme. Present iff `token` is; a
   *  token-only provider that omits this is treated by `buildMcpConfigSnippet`
   *  as `Authorization: Bearer <token>`. */
  authHeaders?: Record<string, string>
  /**
   * Expose an app port on the sandbox and return its public URL. E2B returns
   * `https://<port>-<sandboxId>.e2b.app`. A loopback bind is enough inside the
   * VM: E2B forwards loopback ports unless the box was created with
   * `network.exposeLocalhostPorts: false`. The server still receives the
   * public name as `Host`, so one that checks it (`app serve` does, for tool
   * calls) has to listen on 0.0.0.0 or declare that origin.
   *
   * Optional: providers that cannot expose arbitrary ports omit this method.
   * Callers should check for presence before calling, or catch
   * `SandboxPortExposureUnsupportedError` when using `exposePort()`.
   */
  expose?(port: number): Promise<{ url: string }>
  /**
   * Ports resolved at boot time from `SandboxSpec.extraPorts` — a map of
   * port number to public URL. Only present when the spec declared
   * `extraPorts` AND the provider supports exposure. Callers that need a
   * port URL at runtime should use `expose()` directly when this map is
   * absent or doesn't include the target port.
   */
  ports?: Record<number, string>
  /**
   * Run ONE command inside the box and return its exit code + captured
   * stdout/stderr — the seam behind the runtime's `sandbox_exec` MCP tool
   * ("run my tests in the box without moving my whole session there").
   * Optional: providers that cannot shell into the box omit this, and the
   * tool reports a clear unsupported error. Non-zero exits are RESULTS here
   * (the method resolves with their exitCode + streams), not throws — only
   * transport/timeout/setup failures reject.
   */
  exec?(opts: SandboxExecOpts): Promise<SandboxExecResult>
  /**
   * Read ONE file out of the box as raw bytes — how the runtime pulls a
   * `git bundle` back to the host at teardown. `path` is absolute INSIDE the
   * box. Optional: providers that cannot download files omit it. Rejects when
   * the file is missing or the transport fails.
   */
  readFile?(path: string): Promise<Uint8Array>
  /**
   * Write ONE file into the box (creating parent directories) — how the
   * runtime's `sandbox_exec` ships a script/payload too large to inline in the
   * command. `path` is absolute INSIDE the box. Optional: providers that
   * cannot upload files omit it; callers report a clear unsupported error.
   */
  writeFile?(path: string, data: Uint8Array): Promise<void>
  /**
   * The paired host's identity, present ONLY for the `device` sandbox
   * provider (`device:<fingerprint-or-name>` targets — the provider can
   * never guarantee it for a generic vendor sandbox). `fingerprint` is the
   * resolved REAL fingerprint of the registered host the sandbox
   * bridged onto, even when the caller addressed the device by its
   * user-given name — see `createDeviceSandboxProvider` in the runtime.
   */
  device?: { fingerprint: string }
  /** Tear down the sandbox. `{ force: true }` bypasses the retained-box
   *  pause guard so failure cleanup can explicitly stop a box whose provider
   *  exposes no pause(). */
  stop(opts?: { force?: boolean }): Promise<void>
  /** Pause the sandbox instead of killing it — keeps it reconnectable via
   *  `SandboxProvider.connect(sandboxId, ...)` later. Optional: providers
   *  that can't pause (or don't support reconnect at all) omit it; callers
   *  that want to pause fall back to `stop()` when it's absent. */
  pause?(): Promise<void>
  /**
   * Release THIS session's provider-side claim on the box WITHOUT stopping
   * or pausing it — the shared-box survivor path. A session that leaves a box
   * other sessions still drive must still give back the slot it took at
   * attach (e.g. the computer controller's holder refcount); `stop()` would
   * kill the box under the survivors and `pause()` would suspend it.
   * Optional: providers with no per-session attach bookkeeping omit it.
   * Idempotent: releasing an already-released slot is a no-op.
   */
  detach?(): Promise<void>
  /**
   * Re-arm the box's remaining lifetime to `ms` from now — the same
   * mechanism a provider's own `connect()` already uses to re-arm a resumed
   * box's deadline (e.g. e2b's `sandbox.setTimeout`), exposed here so a host
   * can extend it again on detach WITHOUT a full reconnect, so a long-lived
   * session survives a host daemon restart without the box expiring out
   * from under it. Optional: providers with no fixed lifetime cap omit it.
   */
  extendTimeout?(ms: number): Promise<void>
  /** The lifetime (ms) this box was booted/re-armed with — what a host should
   *  pass to `extendTimeout` when renewing during activity. Absent when the
   *  provider has no fixed lifetime. */
  lifetimeMs?: number
}

/** One-shot command-execution request, as passed to `BootedSandbox.exec` by
 *  the runtime's `sandbox_exec` MCP tool. */
export interface SandboxExecOpts {
  /** Trusted host opt-in to a configured egress credential for this process. */
  githubEgress?: boolean
  /** Shell command to run inside the box, passed verbatim to the provider's
   *  SDK (e.g. e2b's `sandbox.commands.run`, which shells it itself). */
  command: string
  /** Absolute path INSIDE the box to run the command from (e.g. e2b's
   *  `/home/user`). Provider-specific path semantics — callers must pass a
   *  path that exists in the box, never a HOST path. */
  cwd?: string
  /** Extra env vars for THIS command only (merged onto the box's own
   *  sandbox-level env by the provider's SDK; not persisted). */
  env?: Record<string, string>
  /** Per-command timeout in ms — what the box kills the process after when
   *  exceeded. Provider-dependent error shape on expiry (e.g. e2b throws a
   *  TimeoutError); the caller treats any throw as a failed exec. */
  timeoutMs?: number
}

/** What a successful `BootedSandbox.exec` reports. The caller truncates the
 *  streams for display — the provider returns them whole. */
export interface SandboxExecResult {
  /** Process exit code (0 = success). Non-zero exits are a NORMAL result
   *  here, not an error: callers decide what to do with them. */
  exitCode: number
  stdout: string
  stderr: string
  /** Wall-clock duration of the exec call, ms. */
  durationMs: number
  /** True when the provider's captured output was clipped BY ITS OWN STREAM
   *  CAP (not the command's exit) — surfaced so a caller pulling a large file
   *  out through a stream-capped exec API knows the data is incomplete.
   *  Absent for providers whose capture is uncapped. */
  truncated?: boolean
}

/**
 * Expose a port on a booted sandbox. Throws `SandboxPortExposureUnsupportedError`
 * when the provider's sandbox handle has no `expose()` method.
 */
export async function exposePort(booted: BootedSandbox, port: number): Promise<{ url: string }> {
  if (!booted.expose) {
    throw new SandboxPortExposureUnsupportedError(
      `sandbox "${booted.sandboxId}" does not support port exposure — ` +
        "the provider has no expose() implementation.",
    )
  }
  return booted.expose(port)
}

/** Env resolved from secrets, handed to `provider.boot`. */
export interface SandboxBootOpts {
  env: Record<string, string>
  /** Persist the id of a retained box before uploading files or running setup. */
  onRetainedSandboxCreated?: (sandboxId: string) => void
  /**
   * How the provider should expose the daemon's port. `"public"` (the
   * default when omitted) is boot-and-drive's ephemeral, provider-owned,
   * ungated URL. `"private"` asks the provider for a PERSISTENT,
   * token-gated URL instead — set by `attachSandbox`, which produces a
   * durable connection descriptor and must never emit an ungated one.
   * Providers that don't support gating simply ignore this and omit
   * `BootedSandbox.token`; the caller is responsible for treating that as
   * a failure when it needed a gated URL.
   */
  expose?: "public" | "private"
  /**
   * Keep the sandbox awake indefinitely for the always-on rendezvous model
   * — set by `attachSandbox` when its own `keepAlive` opt is true. A
   * provider that supports an explicit no-auto-stop/no-expiry assertion
   * (e.g. Box's `ttlSeconds: null`) should (re-)apply it as part of
   * `connect()`, defensively, even if the sandbox already defaults to it.
   * Providers with no such concept simply ignore this.
   */
  keepAlive?: boolean
  /**
   * Optional progress logger for the daemon's own log. Providers that have
   * long, multi-phase boots call this once per phase (e.g. "create
   * requested", "running", "daemon healthy") so an operator can see where a
   * slow boot is stuck. Absent means the provider must stay silent; its
   * package is not a logger.
   */
  log?: (line: string) => void
  /**
   * Aborts a boot whose session was killed while it was still `starting`.
   * Providers with a multi-phase boot should check it between phases and
   * throw `SandboxBootCancelledError`; the caller then tears the box down
   * through its normal failed-boot path instead of adopting the session.
   */
  signal?: AbortSignal
  /**
   * Egress-address health the caller knows about. A provider that picks a pool
   * address itself (`egressIp: "auto"`) consults it and avoids an address that
   * is cooling down for the model, throwing {@link SandboxEgressAllCoolingError}
   * when none is left. Providers without an address pool ignore it.
   */
  egressHealth?: SandboxEgressHealthView
  /**
   * Set when the caller has another placement to fall back to (a non-final
   * placement-ladder rung). A provider that would otherwise wait out a
   * capacity refusal (a fleet unshelving a host) gives up at once when the
   * refusal carries no retry hint, and waits at most once, no longer than this
   * many ms, when it does. Omitted keeps the provider's own wait.
   */
  capacityWaitBudgetMs?: number
  /** Boot-time reattach: leave a running daemon untouched (its sessions must survive). */
  reattach?: boolean
}

/** A cooldown on one egress address for the session's model. */
export interface SandboxEgressCooldown {
  /** Epoch ms the cooldown ends. */
  until: number
  /** Why the address is cooling (`usage-limit`, `rate-limit`, ...). */
  errorClass: string
}

/** Read-only view of the egress health ledger, scoped to one model. */
export interface SandboxEgressHealthView {
  /** The model the session will run; cooldowns are per (address, model). */
  model: string
  /** The active cooldown for `publicIp` and `model`, or undefined when healthy. */
  cooling(publicIp: string): SandboxEgressCooldown | undefined
}

/** One address-pool slot as a provider reports it. */
export interface SandboxEgressSlot {
  /** Pool slot id, the value `egressIp` selects explicitly (`a`..`f`). */
  id: string
  /** Public address traffic from this slot leaves from. */
  publicIp: string
  /** Boxes currently using the slot, when reported. */
  computers?: number
}

/** One slot that was skipped because its address is cooling down. */
export interface SandboxEgressCoolingSlot {
  slot: string
  publicIp: string
  until: string
  errorClass: string
}

/**
 * Thrown by a provider's boot when `egressIp: "auto"` found every pool slot
 * cooling down for the model. Nothing was booted. A placement ladder treats it
 * as "advance without booting"; match it with
 * {@link isSandboxEgressAllCoolingError} or its stable `code`.
 */
export class SandboxEgressAllCoolingError extends Error {
  readonly code = "sandbox_egress_all_cooling"
  readonly model: string
  readonly slots: readonly SandboxEgressCoolingSlot[]

  constructor(model: string, slots: readonly SandboxEgressCoolingSlot[]) {
    super(
      `every egress slot is cooling down for model "${model}" (` +
        `${slots.map(s => `${s.slot} ${s.publicIp} until ${s.until} [${s.errorClass}]`).join("; ")}); no box was booted`,
    )
    this.name = "SandboxEgressAllCoolingError"
    this.model = model
    this.slots = slots
  }
}

/** Structural check (name + code, so it works across package boundaries and with mocks). */
export function isSandboxEgressAllCoolingError(err: unknown): err is SandboxEgressAllCoolingError {
  return (
    err instanceof Error &&
    err.name === "SandboxEgressAllCoolingError" &&
    (err as { code?: unknown }).code === "sandbox_egress_all_cooling"
  )
}

/** Thrown by a provider's boot/connect when the caller cancelled a spawn
 *  while the box was still booting. The caller must not register a session
 *  for it; the box is expected to be cleaned up by the failed-boot path. */
export class SandboxBootCancelledError extends Error {
  /** The provider box id, when it was known before the cancel was observed. */
  readonly sandboxId?: string
  /** Concrete provider that was booting, when a composite provider (`auto`)
   *  tagged the error — so the failed-boot ledger row names a resolvable
   *  provider instead of the composite slug. */
  provider?: string

  constructor(message = "sandbox boot cancelled", sandboxId?: string) {
    super(message)
    this.name = "SandboxBootCancelledError"
    if (sandboxId !== undefined) this.sandboxId = sandboxId
  }
}

/** Structural check (name-based, so it works across package boundaries and
 *  with mocked errors). */
export function isSandboxBootCancelledError(err: unknown): err is SandboxBootCancelledError {
  return err instanceof Error && err.name === "SandboxBootCancelledError"
}

/**
 * Thrown by a provider's `connect()` when the provider answers that the
 * sandbox id no longer exists (e2b's `"Sandbox Not Found"` 404) — the box
 * died out from under the session while the local ledger still shows it
 * paused/connected. Distinct from a generic connect failure so callers
 * (session-spawn's reconnect path, the ledger) can mark the row GONE
 * instead of leaving a phantom paused box on the books.
 */
export class SandboxBoxGoneError extends Error {
  constructor(sandboxId: string, cause?: unknown) {
    super(
      `sandbox "${sandboxId}" no longer exists on its provider — the box is gone ` +
        "(the session descriptor and ledger can outlive a provider-reaped box).",
    )
    this.name = "SandboxBoxGoneError"
    this.cause = cause
  }
}

/** Structural check (name-based, so it works across package boundaries and
 *  with mocked errors) — true when the error means "the box is gone". */
export function isSandboxBoxGoneError(err: unknown): boolean {
  return err instanceof Error && err.name === "SandboxBoxGoneError"
}

/**
 * Provider-neutral state of a box.
 * - `running`: compute is allocated.
 * - `paused`: suspended with memory kept.
 * - `stopped`: disk kept, no compute and no memory.
 * - `failed`: the provider reports the box in an error state.
 * - `gone`: there is no box behind the id.
 */
export type SandboxStatus = "running" | "paused" | "stopped" | "failed" | "gone"

/** What a `SandboxProvider.probe` liveness check reports about a box. */
export interface SandboxProbeResult {
  /** False means the provider answers the id is gone (404 / not-found). */
  alive: boolean
  /** `state` mapped onto the shared vocabulary. Absent when the provider
   *  reports no state, a transitional one or one the provider package does not
   *  know — never guessed. `alive: false` always comes with `"gone"`. */
  status?: SandboxStatus
  /** Provider-reported box state, verbatim, when available. */
  state?: string
  /** Provider-reported traffic-triggered resume setting (`lifecycle.autoResume`),
   *  when the provider exposes it. */
  autoResume?: boolean
  /** ISO-8601 instant at which the provider's current lease on a running box
   *  ends, when the provider reports it. */
  endsAt?: string
  /** What the provider does to the box at `endsAt`, when it reports it. */
  onTimeout?: "pause" | "kill" | "stop"
}

/**
 * One box as the PROVIDER's control plane reports it - the shape
 * `SandboxProvider.listBoxes` returns. It is deliberately thin: the gc only
 * needs the identity, the state, how many session slots the provider still
 * counts for the box, and (when the provider knows it) the memory the box
 * holds and when it was created.
 */
export interface SandboxProviderBox {
  /** Provider-assigned box id - the same id `boot()` returned. */
  id: string
  /** Provider-reported state ("running", "stopped", …), when available. */
  state?: string
  /** The agentproto session that booted the box, when the provider recorded
   *  it (e2b: the `owner` metadata stamped at boot). */
  owner?: string
  /** Session slots the provider still counts for this box. */
  sessions?: number
  /** Memory the box holds, in MiB - when the provider reports it. */
  memoryMiB?: number
  /** Creation timestamp (ISO-8601) - when the provider reports it. */
  createdAt?: string
}

/**
 * One box as the unified inventory surface reports it
 * (`SandboxProvider.list`). Wider than `SandboxProviderBox`: identity,
 * ownership, sizing and activity, as far as the provider's control plane
 * knows them.
 *
 * Missing means UNKNOWN: a field the provider does not report stays
 * `undefined` and is never inferred from another field (in particular a
 * missing `tenantId`/`endUser` is not "the default tenant").
 */
export interface SandboxBox {
  /** Provider-assigned box id - the same id `boot()` returned. */
  id: string
  /** Concrete provider that owns the box. */
  provider: "computer" | "e2b"
  /** Provider-reported state ("running", "stopped", …), when available. */
  state?: string
  /** Owning product tenant, when the provider reports it. */
  tenantId?: string
  /** End user inside the tenant, when the provider reports it. */
  endUser?: string
  /** The agentproto session that booted the box, when the provider recorded
   *  it (e2b: the `owner` metadata stamped at boot). */
  owner?: string
  /** That session's label, when the provider recorded it. */
  label?: string
  /** Provider host identifier (the computer controller's `hostId`), when
   *  reported. */
  host?: string
  /** Virtual CPUs allocated to the box, when reported. */
  cpus?: number
  /** Memory the box holds, in MiB - when reported. */
  memoryMiB?: number
  /** Creation timestamp (ISO-8601) - when reported. */
  createdAt?: string
  /** Start of the current active interval (ISO-8601) - when reported. */
  activeSince?: string
  /** Last activity timestamp (ISO-8601) - when reported. */
  lastActivityAt?: string
  /** Public egress address, `null` when the provider says the box has none,
   *  `undefined` when the provider does not report egress. */
  egressIp?: string | null
  /** Session slots the provider still counts for this box, when reported. */
  sessions?: number
  /** Accumulated cost in EUR, when the provider reports it; `null` when it
   *  knows the box but has no cost model. */
  costEur?: number | null
}

/**
 * One usage window, the exact W0 `UsageWindow` shape from
 * `projects/computer/CONTRACT-SCALE.md` (camelCase JSON, ISO-8601 UTC
 * times, integer seconds, EUR). Providers map their own ledger onto this
 * without adding or renaming fields.
 */
export interface SandboxUsageWindow {
  /** Box id the window belongs to. */
  computer: string
  /** Owning product tenant. */
  tenantId: string
  /** End user inside the tenant, when the ledger knows it. */
  endUser?: string
  /** Concrete provider that produced the window. */
  provider: "computer" | "e2b"
  /** Provider host identifier, when the provider reports it. */
  host?: string
  /** Window start (ISO-8601). */
  from: string
  /** Window end (ISO-8601). */
  to: string
  /** Seconds the box was active in the window. */
  activeSec: number
  /** `activeSec * cpus`. */
  vcpuSec: number
  /** `activeSec * memoryMiB / 1024`. */
  gibSec: number
  /** Cost for the window in EUR, from the provider's cost model; `null`
   *  when the host has no price model, never `0`. */
  costEur: number | null
  /** Opening ledger event id, when the provider exposes one (the fleet
   *  dedupes windows on it). */
  eventId?: string
}

/**
 * Backend-agnostic sandbox lifecycle. Concrete implementations (e2b, modal,
 * daytona, blaxel, …) live in their own packages so this one stays free of
 * vendor SDK dependencies — see `@agentproto/sandbox-e2b`.
 */
export interface SandboxProvider {
  readonly egressCredentials?: SandboxEgressCredentials
  boot(spec: SandboxSpec, opts: SandboxBootOpts): Promise<BootedSandbox>
  /** Supports `config.retain` at boot and removes paused expiry on an
   *  existing box. Returns a warning if provider-side protection is partial. */
  protectFromExpiry?(sandboxId: string): Promise<string | undefined>
  /** Reconnect to an already-booted (possibly paused) sandbox instead of
   *  booting a fresh one — the reuse path (`agent_start.sandbox.reuse`).
   *  Optional: providers that can't reconnect (e.g. the `local` passthrough,
   *  which tears down its temp workspace on `stop()`) omit it; the runtime
   *  errors clearly when reuse is requested against such a provider.
   *  A connect that fails must never destroy the box: it did not create it. */
  connect?(sandboxId: string, spec: SandboxSpec, opts: SandboxBootOpts): Promise<BootedSandbox>
  /**
   * Open an existing box for a ONE-SHOT command (`sandbox_exec`) without
   * joining a session. Optional: providers that can expose `exec` on an
   * already-running box without taking a session slot (and without probing,
   * restarting or re-tokening its daemon) implement it; `sandbox_exec` uses
   * it when present and falls back to `connect()` otherwise. The returned
   * handle is not an ownership claim: its `stop()` must never detach a
   * session or tear down the box.
   */
  connectForExec?(sandboxId: string, spec: SandboxSpec, opts: SandboxBootOpts): Promise<BootedSandbox>
  /**
   * The provider's egress address pool, when it brokers one: each slot's id,
   * public address and load. Optional: providers without an address pool omit
   * it. Read-only, no box is booted.
   */
  egressPool?(spec: SandboxSpec): Promise<SandboxEgressSlot[]>
  /**
   * Liveness probe against the PROVIDER (not the box's daemon): answers
   * whether the sandbox id still exists at all — the signal a box death
   * needs, distinct from a session dying. Polling the provider's control
   * plane (`GET /sandboxes/:id`, 404 ⇒ gone) is deliberately cheap.
   * `{ alive: false }` means the provider answered the id is gone; a THROWN
   * error means the check itself failed (callers treat a throw as
   * "unknown", never as death). Optional: providers with no such API omit
   * it; a caller reading `sandboxAlive` then reports "unknown".
   */
  probe?(sandboxId: string): Promise<SandboxProbeResult>
  /**
   * Destroy the box on the provider control plane WITHOUT connecting to it.
   * The teardown/gc counterpart of `connect()` + `stop()`: connecting to an
   * existing box implies RESUMING a suspended one first, on providers whose
   * resume allocates RAM/CPU (the `computer` controller) — capacity a
   * crowded host does not have, and exactly what made `sandbox rm --box`
   * fail with "host capacity exhausted" even though deleting a box frees
   * resources. `remove` needs no capacity: a suspended box is deleted as-is
   * (its RAM snapshot is freed), releasing MORE than it ever costs.
   * Must treat "the id is already gone" as SUCCESS (idempotent) so gc passes
   * converge; only a provider-side rejection propagates.
   * SHARED-BOX SAFETY (AIP-36): by DEFAULT `remove` must NOT force the
   * destroy past a controller that still counts attached sessions — a
   * shared box under live sessions must not be destroyed just because one
   * caller asked. Providers that accept `opts.force` treat `409` asked
   * without force as a soft "still in use" (non-fatal), and the ONLY
   * caller that may force the gc path, after its attaché candidate check.
   * Optional: providers that cannot destroy without a live control-plane
   * route omit it; callers fall back to `connect()` + `stop()`.
   */
  remove?(sandboxId: string, opts?: { force?: boolean }): Promise<void>
  /**
   * Pause the box on the provider control plane WITHOUT connecting to it, so
   * the gc can pause a box whose daemon is broken and never wakes a paused
   * one. Already paused is success; a box that no longer exists throws
   * `SandboxBoxGoneError`. Optional: callers fall back to `connect()` +
   * `pause()`.
   */
  pause?(sandboxId: string): Promise<void>
  /**
   * Release ONE session's provider-side claim on a box WITHOUT connecting to
   * it (connecting resumes a suspended box, which needs capacity). The gc
   * calls it for a session that died or vanished without closing its handle,
   * so its slot stops counting against the box's session cap. `holder` is the
   * stable session identity the claim was taken under. Idempotent; an unknown
   * box or holder is success. Optional: providers with no per-session claim
   * omit it.
   */
  releaseSession?(sandboxId: string, holder: string): Promise<void>
  /**
   * List the boxes this provider's control plane still holds - the surface
   * the orphan-box gc reads. A box the provider still lists (and still
   * charges RAM for) that no live agentproto session references is an
   * ORPHAN: the provider keeps it (and its memory) while nobody can use it.
   * Optional: providers whose control plane cannot enumerate their boxes
   * omit it, and the gc simply has no candidate for that provider.
   */
  listBoxes?(): Promise<SandboxProviderBox[]>
  /**
   * List the boxes for the unified inventory surface. Same control-plane
   * read as `listBoxes`, with the ownership/sizing/activity fields the
   * fleet and ops views need. Providers that cannot enumerate boxes omit
   * it. `from`/`to` optionally scope a provider that can filter its view by
   * time; providers with no such filter ignore them.
   */
  list?(opts?: { from?: string; to?: string }): Promise<SandboxBox[]>
  /**
   * Usage windows the provider's ledger covers for `[from, to]`, one per
   * active interval, optionally restricted to one `endUser`. Providers
   * without a usage ledger omit it. Windows are mapped exactly as
   * `SandboxUsageWindow`; unknown fields stay absent rather than being
   * filled in.
   */
  usage?(opts: { from: string; to: string; endUser?: string }): Promise<SandboxUsageWindow[]>
}

/** Which secrets to resolve into the sandbox's env, and how. */
export interface SandboxSecretsConfig {
  /** Secret slugs to resolve (e.g. `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`). */
  slugs: readonly string[]
  /** Resolves a slug to its value. Defaults to reading `process.env[slug]`. */
  resolver?: SecretResolver
}

export interface CreateSandboxAgentSessionHostOpts {
  provider: SandboxProvider
  spec: SandboxSpec
  secrets: SandboxSecretsConfig
  onRetainedSandboxCreated?: SandboxBootOpts["onRetainedSandboxCreated"]
  /** Consult the host's durable retention policy during failure cleanup. */
  isSandboxRetained?: (sandboxId: string) => boolean
  /** Drop the durable retention marker after an explicit fallback stop of a
   *  retained box whose provider exposes no pause(). */
  onRetainedSandboxReleased?: (sandboxId: string) => void
  /** Reconnect to this existing sandbox id instead of booting a fresh box —
   *  requires `provider.connect`; throws a clear error otherwise. */
  sandboxId?: string
  /** Optional per-phase boot logger forwarded to the provider; see
   *  `SandboxBootOpts.log`. Absent keeps the provider silent. */
  log?: (line: string) => void
  /** Abort a boot whose session was killed mid-provision; see
   *  `SandboxBootOpts.signal`. */
  signal?: AbortSignal
  /** Egress health forwarded to the provider; see `SandboxBootOpts.egressHealth`. */
  egressHealth?: SandboxEgressHealthView
  /** Capacity-wait ceiling forwarded to the provider; see `SandboxBootOpts.capacityWaitBudgetMs`. */
  capacityWaitBudgetMs?: number
  /** Set by the boot-time reattach pass: the box may still host live sessions,
   *  so a provider must not restart or kill its daemon to re-token it. */
  reattach?: boolean
}

export type SandboxAgentSessionHost = DaemonAgentSessionHost & {
  /** Read the provider's control plane without waking the sandbox. */
  probe?(): Promise<SandboxProbeResult>
  /** The booted sandbox daemon's MCP endpoint (`BootedSandbox.mcpUrl`) —
   *  surfaced so a caller can drive the box's OTHER daemon tools (app_install,
   *  command_execute, …) the same way the session host drives agent_start. */
  mcpUrl: string
  /** Provider-assigned sandbox id (`BootedSandbox.sandboxId`) — surfaced so a
   *  caller can record it (there's no local PID for a sandboxed session). */
  sandboxId: string
  /** Concrete provider that produced the box (`BootedSandbox.provider`) —
   *  forwarded so a caller records the ACTUAL backend, not the requested
   *  composite slug. Absent for a single-provider boot. */
  provider?: BootedSandbox["provider"]
  /** How a composite provider chose the backend (`BootedSandbox.choice`) —
   *  forwarded for the descriptor + operator log. Absent for a
   *  single-provider boot. */
  choice?: BootedSandbox["choice"]
  /** Headers the box daemon's gated HTTP routes require — the same ones the
   *  MCP connection presents. Absent for an ungated daemon. */
  authHeaders?: Record<string, string>
  /** Ports resolved at boot from `SandboxSpec.extraPorts` — forwarded from
   *  `BootedSandbox.ports` so the runtime can record them on the session
   *  descriptor without reaching into the booted handle after the fact. */
  ports?: Record<number, string>
  /** The egress address brokered for the box — forwarded from
   *  `BootedSandbox.egressIp` so a caller can record it without reaching
   *  into the booted handle after the fact. Absent when the provider has no
   *  egress-IP concept. */
  egressIp?: BootedSandbox["egressIp"]
  /** The paired host's resolved fingerprint — forwarded from
   *  `BootedSandbox.device`, present only for the `device` provider
   *  (BOOTSTRAP P7a's `hostFingerprint` source). */
  device?: BootedSandbox["device"]
  /** Expose an app port and return its public URL — forwarded from
   *  `BootedSandbox.expose`. Absent when the provider doesn't support it. */
  expose?: BootedSandbox["expose"]
  /** Run one command inside the box — forwarded from `BootedSandbox.exec`.
   *  Absent when the provider can't shell into the box. */
  exec?: BootedSandbox["exec"]
  /** Download one file from the box — forwarded from `BootedSandbox.readFile`.
   *  Absent when the provider can't. */
  readFile?: BootedSandbox["readFile"]
  /** Upload one file into the box — forwarded from `BootedSandbox.writeFile`.
   *  Absent when the provider can't. */
  writeFile?: BootedSandbox["writeFile"]
  /** Re-arm the box's remaining lifetime — forwarded from
   *  `BootedSandbox.extendTimeout`. Absent when the provider has no fixed
   *  lifetime cap to re-arm. */
  extendTimeout?: BootedSandbox["extendTimeout"]
  /** The box's configured lifetime — forwarded from `BootedSandbox.lifetimeMs`. */
  lifetimeMs?: BootedSandbox["lifetimeMs"]
  /** Close the daemon connection AND tear down the sandbox. `{ force: true }`
   *  bypasses the retained-box pause guard for failure cleanup. */
  stop(opts?: { force?: boolean }): Promise<void>
  /** Close the daemon connection and PAUSE the sandbox instead of killing
   *  it — only present when the booted sandbox supports `pause()`. */
  pause?(): Promise<void>
  /** Close the daemon connection and release THIS session's provider-side
   *  claim on the box, leaving the box itself running for other sessions —
   *  only present when the booted sandbox supports `detach()`. */
  detach?(): Promise<void>
}

/**
 * Resolve `secrets` into an env map, boot (or, when `opts.sandboxId` is set,
 * reconnect to) the sandbox with it, then connect the #202 daemon host to
 * the sandbox's exposed MCP URL. `stop()` closes the daemon connection
 * before tearing down the sandbox (never leaks the box on a client-side
 * error); `pause()` does the same but pauses rather than kills.
 */
export async function createSandboxAgentSessionHost(
  opts: CreateSandboxAgentSessionHostOpts,
): Promise<SandboxAgentSessionHost> {
  const env = await resolveSandboxSecretsEnv(opts.secrets)
  let booted: BootedSandbox
  if (opts.sandboxId !== undefined) {
    if (!opts.provider.connect) {
      throw new Error(
        `createSandboxAgentSessionHost: reuse requested for sandbox "${opts.sandboxId}", ` +
          "but this provider has no connect() — it can only boot fresh sandboxes.",
      )
    }
    booted = await opts.provider.connect(opts.sandboxId, opts.spec, {
      env,
      ...(opts.log ? { log: opts.log } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.reattach ? { reattach: true } : {}),
    })
  } else {
    booted = await opts.provider.boot(opts.spec, {
      env,
      ...(opts.onRetainedSandboxCreated ? { onRetainedSandboxCreated: opts.onRetainedSandboxCreated } : {}),
      ...(opts.log ? { log: opts.log } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.egressHealth ? { egressHealth: opts.egressHealth } : {}),
      ...(opts.capacityWaitBudgetMs !== undefined ? { capacityWaitBudgetMs: opts.capacityWaitBudgetMs } : {}),
    })
  }
  // A box whose public edge has NO provider-side auth of its own (InstaBox)
  // gates its daemon with a per-box bearer; Box's private path gates with a
  // `_port_auth` cookie. Surface whatever `booted.authHeaders`/`token` the
  // provider returned so the immediate host connection authenticates too —
  // without this the boot succeeds but the daemon MCP connect 401s, the box
  // gets reaped, and `agent_start` always fails. Absent ⇒ unchanged.
  const headers =
    booted.authHeaders ??
    (booted.token ? { Authorization: `Bearer ${booted.token}` } : undefined)
  let host: DaemonAgentSessionHost
  try {
    host = await connectDaemonAgentSessionHost({
      url: booted.mcpUrl,
      ...(headers ? { headers } : {}),
    })
  } catch (err) {
    // The box EXISTS at this point — the daemon connection on top of it
    // failed. Reap it so a failed boot never leaves a live box behind:
    // pause a REconnected box when the provider supports it (it was already
    // there before this spawn, so keep it reconnectable), kill a box this
    // spawn just created (nothing earlier lives in it). Then rethrow
    // annotated so the caller can stamp the ledger with the actual outcome.
    const retained = opts.spec.config?.retain === true || opts.isSandboxRetained?.(booted.sandboxId) === true
    const pauseIt = (retained || opts.sandboxId !== undefined) && booted.pause !== undefined
    let cleanedUp: "paused" | "stopped" | "failed"
    if (pauseIt) {
      cleanedUp = await booted.pause!().then(() => "paused" as const, () => "failed" as const)
    } else {
      // Includes a retained box whose provider exposes no pause(): fall back
      // to an explicit stop instead of leaving it running unaccounted-for.
      cleanedUp = await booted.stop().then(() => "stopped" as const, () => "failed" as const)
      if (retained && cleanedUp === "stopped") opts.onRetainedSandboxReleased?.(booted.sandboxId)
    }
    throw new SandboxHostBootFailedError(
      err instanceof Error ? err.message : String(err),
      {
        sandboxId: booted.sandboxId,
        cleanedUp,
        ...(booted.provider !== undefined ? { provider: booted.provider } : {}),
      },
    )
  }
  // The daemon connection of a dead or unreachable box often fails to close
  // cleanly. That must never skip the provider-side stop/pause/detach: the
  // provider call is what releases the session slot and the box, so a throwing
  // close would leak both exactly when the session died.
  const closeHostThen = async (release: () => Promise<void>): Promise<void> => {
    try {
      await host.close()
    } catch {
      // best-effort: the provider release below is the part that must run
    }
    await release()
  }
  return {
    ...host,
    mcpUrl: booted.mcpUrl,
    sandboxId: booted.sandboxId,
    ...(opts.provider.probe ? { probe: () => opts.provider.probe!(booted.sandboxId) } : {}),
    ...(booted.provider !== undefined ? { provider: booted.provider } : {}),
    ...(booted.choice !== undefined ? { choice: booted.choice } : {}),
    ...(headers ? { authHeaders: headers } : {}),
    ...(booted.ports ? { ports: booted.ports } : {}),
    ...(booted.egressIp !== undefined ? { egressIp: booted.egressIp } : {}),
    ...(booted.expose ? { expose: booted.expose.bind(booted) } : {}),
    ...(booted.exec ? { exec: booted.exec.bind(booted) } : {}),
    ...(booted.readFile ? { readFile: booted.readFile.bind(booted) } : {}),
    ...(booted.writeFile ? { writeFile: booted.writeFile.bind(booted) } : {}),
    ...(booted.extendTimeout ? { extendTimeout: booted.extendTimeout.bind(booted) } : {}),
    ...(booted.lifetimeMs !== undefined ? { lifetimeMs: booted.lifetimeMs } : {}),
    async stop(stopOpts?: { force?: boolean }): Promise<void> {
      await closeHostThen(async () => {
        const retained = opts.spec.config?.retain === true || opts.isSandboxRetained?.(booted.sandboxId)
        if (retained && stopOpts?.force !== true) {
          if (!booted.pause) {
            throw new Error(`Sandbox "${booted.sandboxId}" is retained, but its provider exposes no pause().`)
          }
          await booted.pause()
        } else {
          await booted.stop()
        }
      })
    },
    ...(booted.pause
      ? {
          async pause(): Promise<void> {
            await closeHostThen(() => booted.pause!())
          },
        }
      : {}),
    ...(booted.detach
      ? {
          async detach(): Promise<void> {
            await closeHostThen(() => booted.detach!())
          },
        }
      : {}),
  }
}

const defaultProcessEnvResolver: SecretResolver = name => process.env[name] ?? null

/** Resolve every configured slug, failing loudly (no silent gaps in the sandbox env). */
async function resolveSandboxSecretsEnv(
  config: SandboxSecretsConfig,
): Promise<Record<string, string>> {
  const resolver = config.resolver ?? defaultProcessEnvResolver
  const env: Record<string, string> = {}
  for (const slug of config.slugs) {
    const value = await resolver(slug)
    if (value === null || value === undefined) {
      throw new Error(
        `createSandboxAgentSessionHost: missing secret "${slug}" — set it in the ` +
          "host process's environment, or pass a resolver that can supply it.",
      )
    }
    assertSafeSecretValue(slug, value)
    env[slug] = value
  }
  return env
}
