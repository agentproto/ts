/**
 * e2b `SandboxProvider` — boots the pre-built `agentproto-workstation`
 * template, ensures the agentproto daemon is listening on it, and exposes
 * the daemon's `/mcp` endpoint via `sandbox.getHost()` so
 * `createSandboxAgentSessionHost` (`@agentproto/sandbox`) can hand it
 * straight to `connectDaemonAgentSessionHost`.
 *
 * `getHost(port)` returns a publicly reachable hostname for that port
 * directly — e2b's per-sandbox auth token (`SandboxOpts.secure`) gates the
 * SDK's own control-plane (envd) traffic, not arbitrary listening ports the
 * sandbox process opens, so no extra auth header is threaded through here.
 * The daemon's OWN origin allowlist is a separate gate, though: it defaults
 * to `localhost:*`, which rejects a connection from this host process
 * against the sandbox's public `https://<getHost>` origin. `--allow-origin`
 * is passed the sandbox's own getHost origin to open that gate.
 *
 * The workstation template MAY already autostart the daemon; since that
 * can't be verified without a live template, this provider checks health
 * first and only issues the start command when the daemon isn't already
 * responding — correct either way. When it does start the daemon on a
 * non-proven template, it first updates the CLI (custom templates can lag
 * behind). The boot install is skipped by default ONLY when the template's
 * recorded `baked` block (templates/workstation/versions.json, via the
 * generated module) proves the image already carries the requested pin —
 * an unproven bake (`baked: null` fields, e.g. the current out-of-band
 * stable image) keeps the legacy install. An explicit `updateCliOnBoot`
 * overrides either way.
 */

import { randomBytes } from "node:crypto"
import { checkGithubNodeReachability, createE2bEgressCredentials, nodeTrustEnv, scrubEgressPlaceholders } from "./egress-credentials.js"
import { CommandExitError, Sandbox, SandboxNotFoundError, TemplateNotFoundError } from "e2b"
import type { SandboxInfo } from "e2b"
import type {
  BootedSandbox,
  SandboxBootOpts,
  SandboxBox,
  SandboxExecOpts,
  SandboxExecResult,
  SandboxProbeResult,
  SandboxProvider,
  SandboxProviderBox,
  SandboxSpec,
  SandboxUsageWindow,
} from "@agentproto/sandbox"
import { SandboxBootCancelledError, SandboxBoxGoneError, scrubCommandFromMessage } from "@agentproto/sandbox"
import {
  DEFAULT_SIZE,
  DEFAULT_TEMPLATE,
  SIZES,
  TEMPLATES,
  type WorkstationSize,
} from "./template-versions.generated.js"

/** Re-exported from the generated module (single source:
 *  `templates/workstation/versions.json` via scripts/sync-templates.mjs). */
export { DEFAULT_SIZE, DEFAULT_TEMPLATE, SIZES, TEMPLATES, type WorkstationSize }

/** `serve.ts`'s default port (`DEFAULT_MCP_URL` in `@agentproto/session-presets`). */
const DEFAULT_PORT = 18790
/**
 * Default sandbox LIFETIME. e2b's own default is 5 minutes (`SandboxOpts.
 * timeoutMs @default 300_000`) — lethal for real agent work: boot (~30s) +
 * `npm i -g` (~90s) + a multi-minute agent turn crosses 5:00 mid-turn, e2b
 * reaps the VM, and the next request cold-boots it WITHOUT the daemon —
 * surfacing as the baffling `"The sandbox is running but port is not open"`
 * 502 (observed live killing a PR-review turn). `config.timeoutMs` still
 * overrides in either direction.
 *
 * This is the box's lifetime from its last re-arm, not a cap on the session:
 * the runtime's sandbox session proxy re-arms it (`extendTimeout`, same
 * duration) on prompt dispatch, on streamed events, and every 10 minutes
 * while a turn is in flight even if it streams nothing (one long tool call).
 * An idle box is left to expire. Ahead of the deadline the proxy either
 * renews once more (turn in flight) or runs a final checkpoint while the box
 * is still reachable — see `BOX_ACTIVE_RENEW_INTERVAL_MS` /
 * `BOX_DEADLINE_GUARD_LEAD_MS` in `@agentproto/runtime`.
 */
export const DEFAULT_SANDBOX_TIMEOUT_MS = 45 * 60_000
/** Account-level ceiling: `sandbox.setTimeout` rejects anything above 1 hour
 *  ("Timeout cannot be greater than 1 hours").
 *
 *  ROOT CAUSE of the "active session dies at start+~60min" field reports
 *  (sess_795b8c58 / e39cd4da / 7d29436b, 2026-10-16): on the Hobby/Base plan
 *  e2b enforces a cap on CONTINUOUS sandbox runtime — "Sandboxes can run
 *  continuously for up to 24 hours (Pro) or 1 hour (Hobby)" — i.e. ~1h from
 *  box CREATION, whatever `setTimeout` does. Renewal-while-active is already
 *  in place (the runtime proxy heartbeats `extendTimeout` every 10 min of a
 *  turn and on streamed events, and e2b `setTimeout` does reset the countdown
 *  from now), yet an active box was still reaped at start+59min because the
 *  plan's total-run window ran out. Keeping a box alive past that is
 *  impossible on such a plan (only Pro, or e2b pause/resume, escapes it): a
 *  box whose work is delivered is left to expire, and the runtime now
 *  classifies that death as `endedReason: "sandbox-expired"` (a clean end
 *  with the delivered branch as artifact), not `crashed`. */
export const MAX_SANDBOX_TIMEOUT_MS = 60 * 60_000
/** How long a box this provider PAUSED is kept before e2b deletes it, unless
 *  `config.pausedRetentionMs` says otherwise: 7 days, so a box resumed later
 *  in the week still has its disk and memory state. Without a retention e2b
 *  keeps a paused box until it is killed — nothing collects a forgotten one,
 *  so paused boxes accumulate with every abandoned session. */
export const DEFAULT_PAUSED_RETENTION_MS = 7 * 24 * 60 * 60_000
/** e2b's own bounds for `lifecycle.pausedRetentionMs`: 1 hour to 100 years. */
export const MIN_PAUSED_RETENTION_MS = 60 * 60_000
export const MAX_PAUSED_RETENTION_MS = 100 * 365 * 24 * 60 * 60_000
const DEFAULT_WORKSPACE = "/home/user"
/** Fixed box user home so the daemon auth token never sits inside a git workspace. */
const BOX_HOME = "/home/user"
const DAEMON_AUTH_TOKEN_PATH = `${BOX_HOME}/.agentproto/daemon-auth-token`
const DAEMON_CONFIG_PATH = `${BOX_HOME}/.agentproto/config.json`
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`
const HEALTH_PROBE_TIMEOUT_MS = 3_000
const DAEMON_READY_TIMEOUT_MS = 30_000
const POLL_INTERVAL_MS = 500
const UPDATE_CLI_TIMEOUT_MS = 120_000
/** Swap a fresh box gets unless `config.swapMb` says otherwise. The template
 *  ships with none, and a box without swap does not fail cleanly when a
 *  parallel build outgrows its RAM: it either has its agentproto daemon
 *  OOM-killed (the host sees 502, the session's work is stranded) or wedges
 *  for good — reproduced live: a monorepo `pnpm build` at ~3.5 GB usable left
 *  the VM "running" with envd and `/health` unanswering for 10+ minutes. Swap
 *  turns that into a slow build. */
export const DEFAULT_SWAP_MB = 4096
const SWAP_SETUP_TIMEOUT_MS = 60_000
/** Login-shell snippet that carries the box's build env (see
 *  {@link buildProfileCommand}). e2b runs every in-box command as
 *  `/bin/bash -l -c <command>`, and `/etc/profile` sources
 *  `/etc/profile.d/*.sh`, so one file reaches every login-shell process. */
const PROFILE_ENV_PATH = "/etc/profile.d/agentproto-build.sh"
const PROFILE_SOURCE_LINE = `. ${PROFILE_ENV_PATH}`
const BUILD_ENV_SETUP_TIMEOUT_MS = 30_000
/** One-shot `nproc` / `free -m` probe for a custom template's box size. */
const BOX_SIZE_PROBE_TIMEOUT_MS = 15_000

interface E2bSandboxConfig {
  /** Template name/alias or id. Wins over `size` and `AGENTPROTO_E2B_TEMPLATE`
   *  when given. Defaults to the `agentproto-workstation` template alias
   *  (built at `DEFAULT_SIZE`). */
  template?: string
  /** Size preset (`nano` … `xx-large`, see `SIZES`): boots that preset's
   *  `agentproto-workstation-<size>` template. Ignored when `template` is set. */
  size?: WorkstationSize
  /** Port the agentproto daemon listens on inside the sandbox. Default 18790. */
  port?: number
  /** `--workspace` passed to `agentproto serve`. Default `/home/user`. */
  workspace?: string
  /** Sandbox lifetime cap, forwarded to `Sandbox.create`. */
  timeoutMs?: number
  /** Lifetime re-armed when a RESUMED box is reconnected: `connect()` calls
   *  `sandbox.setTimeout` with it. Defaults to `timeoutMs`, then
   *  {@link DEFAULT_SANDBOX_TIMEOUT_MS}, so a reconnect gets the same runway
   *  a fresh boot does. A caller can give reconnects a SHORTER runway without
   *  shortening a fresh boot's lifetime. A reconnect still never shortens an
   *  existing deadline: a running box whose observed `endAt` is already at or
   *  beyond now + this lifetime is left untouched. */
  connectTimeoutMs?: number
  /** What e2b does when the box's lifetime runs out: `"pause"` snapshots the
   *  box (disk + memory, reconnectable, not billed while paused), `"kill"`
   *  destroys it. Defaults to `"pause"`, so a forgotten box keeps its state
   *  instead of being wiped; an explicit value overrides it. See
   *  {@link resolveOnTimeout}. */
  onTimeout?: "pause" | "kill"
  /** Enable E2B traffic-triggered resume for newly created sandboxes. Requires pause on timeout. */
  autoResume?: boolean
  /** Network options forwarded to `Sandbox.create` (AIP-36 `network` block).
   *  `exposeLocalhostPorts: false` closes loopback-bound services to the
   *  public edge; services listening on 0.0.0.0 stay reachable.
   *  `allowPublicTraffic: false` closes the box's public URLs: e2b then
   *  answers 403 to any request without its traffic-access header (and does
   *  not wake a paused box for it). This provider sends that header on its
   *  own calls and in the returned `authHeaders`. Omitted ⇒ e2b's default. */
  network?: { exposeLocalhostPorts?: boolean; allowPublicTraffic?: boolean }
  /** How long e2b keeps a box it PAUSED before deleting it: the box's
   *  `lifecycle.pausedRetentionMs`, in milliseconds. It is the only thing that
   *  bounds a `"pause"` box's afterlife — e2b otherwise keeps a paused box
   *  until it is killed explicitly, so every forgotten box accumulates. Only
   *  used when the effective `onTimeout` is `"pause"` (a `"kill"` box never
   *  pauses, so there is nothing to retain). Defaults to
   *  {@link DEFAULT_PAUSED_RETENTION_MS} (7 days), so a box resumed in the
   *  week after its pause still has its state. `null` keeps paused boxes
   *  indefinitely (e2b's own default, and this provider's behaviour before the
   *  option existed). Must be a whole number of seconds between 1 hour and 100
   *  years, e2b's own bounds; anything else fails the boot with the accepted
   *  range rather than silently retaining every paused box forever. See
   *  {@link resolvePausedRetentionMs}. */
  pausedRetentionMs?: number | null
  /** How long to wait for the health probe before assuming the daemon isn't autostarted. */
  healthProbeTimeoutMs?: number
  /** How long to wait for the daemon to become healthy after starting it. */
  daemonReadyTimeoutMs?: number
  /** Delay between health-probe attempts. */
  pollIntervalMs?: number
  /** Run `npm i -g @agentproto/cli@...` before starting the daemon, so a
   *  stale template bake doesn't pin callers to an old agentproto version.
   *  Default: false when the configured template is the baked stable
   *  workstation one AND the requested cliVersion matches its baked pin
   *  (the bake already carries exactly that CLI) — true otherwise (custom
   *  templates can lag behind). Only runs when this provider is the one
   *  starting the daemon (skipped when the health probe finds it already
   *  autostarted). */
  updateCliOnBoot?: boolean
  /** CLI version to install on boot, pinned instead of a floating `@latest`.
   *  A broken `@agentproto/cli@latest` publish otherwise silently kills the
   *  box on boot; pinning a known-good version (sourced from config, defaulting
   *  to the repo's declared `cliVersion`) makes the boot install reproducible.
   *  Produces `@agentproto/cli@<version>`; when unset, falls back to `@latest`. */
  cliVersion?: string
  /** Extra npm package specs installed globally ALONGSIDE the CLI update
   *  (single `npm i -g` invocation). Load-bearing for adapters: the CLI
   *  update replaces the global install, LOSING any template-baked
   *  `@agentproto/adapter-*` packages (verified against a live template) —
   *  so the adapter the caller intends to spawn must be (re)installed in the
   *  same breath, e.g. `["@agentproto/adapter-claude-sdk@latest"]` (plus
 *  `"@anthropic-ai/claude-code@latest"` for the claude-code adapter's
 *  underlying CLI). Ignored when `updateCliOnBoot` is false or the daemon
 *  was already autostarted healthy. Declaring a non-empty list also
 *  re-enables the boot install when `updateCliOnBoot` is unset — entries
 *  are never silently dropped on the baked-template skip path. */
  installPackages?: string[]
  /** Timeout for the `npm i -g` update command. Default 120s. */
  updateCliTimeoutMs?: number
  /** Extra shell commands host-executed inside the box AFTER the boot `npm i -g`
   *  and BEFORE `agentproto serve` hands control to the agent. Generic
   *  provision-time hook — no policy baked in here; callers decide what to run
   *  (e.g. installing a git hook). Each entry is passed verbatim to
   *  `sandbox.commands.run`. Runs on EVERY boot/connect, even when the health
   *  probe finds the daemon already autostarted — entries must be idempotent. */
  setupCommands?: string[]
  /** Host files written into a FRESH box before the boot install and the
   *  setup commands, e.g. a tarball bundle of a local build that a setup
   *  command then installs (the harness conformance suite ships the PR's own
   *  CLI and adapters this way). `from` is a path on the daemon host and must
   *  resolve inside `AGENTPROTO_SANDBOX_UPLOAD_ROOT` (an env var on the daemon
   *  process); without that env var every upload is refused, so a sandbox
   *  spec can never read arbitrary host files into a box. `to` is an absolute
   *  path in the box. Not re-run on `connect()`. */
  uploads?: Array<{ from: string; to: string }>
  /** Stop any daemon already serving in the box (a template autostart)
   *  before the setup commands, so the daemon this provider starts runs the
   *  CLI the setup commands installed. Default false. */
  restartDaemon?: boolean
  /** Swap file (MiB) enabled on a FRESH boot, before the daemon starts.
   *  Default {@link DEFAULT_SWAP_MB}; `0` disables. Best-effort: a box that
   *  cannot enable swap still boots. Not re-run on `connect()` (a resumed box
   *  keeps its swap). */
  swapMb?: number
  /** Build-environment defaults sized to the box (see {@link buildEnvForBox}):
   *  `NODE_OPTIONS` heap plus workspace/turbo concurrency, derived from the
   *  resolved size preset — probed from the box (`nproc`, `free -m`) once at
   *  boot for an explicit custom `template` — and shipped to every in-box
   *  process (the daemon's start env, plus
   *  `/etc/profile.d/agentproto-build.sh` for login-shell commands such as
   *  the box agent's bash tool). `false` disables it entirely (no env merged,
   *  no profile file written); `{ concurrency, heapMb }` override the computed
   *  numbers (each field independently). Like `swapMb`, a non-finite or
   *  non-positive number is dropped, leaving the computed value for that
   *  field. A caller-provided env var of the same name always wins. */
  buildEnv?: false | { concurrency?: number; heapMb?: number }
  /** The agentproto session the box is booted for, set by the runtime (the
   *  same `config.sessionHolder` the computer provider attaches with).
   *  Written to the sandbox's e2b metadata as `owner`. */
  sessionHolder?: string
  /** The session's label, when the spawn has one. Written as `label`. */
  sessionLabel?: string
  /** Slug of the registered workspace the session works in, when known.
   *  Written as `tenantId`. */
  workspaceSlug?: string
}

function readUploads(value: unknown): Array<{ from: string; to: string }> | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error("e2b: config.uploads must be an array of { from, to }")
  const uploads = value.map((u, i) => {
    const from = (u as { from?: unknown } | null)?.from
    const to = (u as { to?: unknown } | null)?.to
    if (typeof from !== "string" || typeof to !== "string" || from === "" || to === "") {
      throw new Error(`e2b: config.uploads[${i}] needs string "from" and "to" paths`)
    }
    return { from, to }
  })
  return uploads.length > 0 ? uploads : undefined
}

/** Upload read timeout per file (a bundle of local tarballs is tens of MB). */
const UPLOAD_TIMEOUT_MS = 300_000

/**
 * Write `config.uploads` into the box. Every host path must resolve (real
 * path, symlinks followed) inside `AGENTPROTO_SANDBOX_UPLOAD_ROOT`.
 */
async function uploadFiles(sandbox: Sandbox, uploads: Array<{ from: string; to: string }>): Promise<void> {
  const rootEnv = process.env.AGENTPROTO_SANDBOX_UPLOAD_ROOT?.trim()
  if (!rootEnv) {
    throw new Error(
      "e2b: config.uploads refused: AGENTPROTO_SANDBOX_UPLOAD_ROOT is not set on the daemon, so no host file may be read into a box",
    )
  }
  const { readFile, realpath } = await import("node:fs/promises")
  const { isAbsolute, relative, resolve } = await import("node:path")
  const root = await realpath(resolve(rootEnv))
  for (const upload of uploads) {
    let from: string
    try {
      from = await realpath(resolve(upload.from))
    } catch {
      from = resolve(upload.from)
    }
    const rel = relative(root, from)
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`e2b: config.uploads refused: ${upload.from} is outside AGENTPROTO_SANDBOX_UPLOAD_ROOT`)
    }
    if (!isAbsolute(upload.to)) throw new Error(`e2b: config.uploads: box path must be absolute, got ${upload.to}`)
    const data = await readFile(from)
    const copy = new Uint8Array(data.byteLength)
    copy.set(data)
    await sandbox.files.write(upload.to, copy.buffer, { requestTimeoutMs: UPLOAD_TIMEOUT_MS })
  }
}

/**
 * `config.pausedRetentionMs`: absent leaves the default, `null` asks for no
 * retention at all (paused boxes kept indefinitely), and a number is carried
 * through for {@link resolvePausedRetentionMs} to bounds-check once the
 * effective `onTimeout` is known. A value of the wrong type is refused here
 * rather than dropped: falling back to the default would look like the option
 * was honoured when it was not.
 */
function readPausedRetentionMs(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return value
  if (typeof value !== "number") {
    throw new Error(
      `e2b sandbox: config.pausedRetentionMs must be a number of milliseconds or null ` +
        `(keep paused boxes indefinitely), got ${JSON.stringify(value)}`,
    )
  }
  return value
}

function readNetworkOptions(
  value: unknown,
): { exposeLocalhostPorts?: boolean; allowPublicTraffic?: boolean } | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("e2b sandbox: config.network must be an object")
  }
  const raw = value as Record<string, unknown>
  if (raw.exposeLocalhostPorts !== undefined && typeof raw.exposeLocalhostPorts !== "boolean") {
    throw new Error("e2b sandbox: config.network.exposeLocalhostPorts must be a boolean")
  }
  if (raw.allowPublicTraffic !== undefined && typeof raw.allowPublicTraffic !== "boolean") {
    throw new Error("e2b sandbox: config.network.allowPublicTraffic must be a boolean")
  }
  const out: { exposeLocalhostPorts?: boolean; allowPublicTraffic?: boolean } = {}
  if (typeof raw.exposeLocalhostPorts === "boolean") out.exposeLocalhostPorts = raw.exposeLocalhostPorts
  if (typeof raw.allowPublicTraffic === "boolean") out.allowPublicTraffic = raw.allowPublicTraffic
  return Object.keys(out).length > 0 ? out : undefined
}

function readE2bConfig(spec: SandboxSpec): E2bSandboxConfig {
  const config = (spec.config ?? {}) as Record<string, unknown>
  return {
    template: typeof config.template === "string" ? config.template : undefined,
    size: readSize(config.size),
    port: typeof config.port === "number" ? config.port : undefined,
    workspace: typeof config.workspace === "string" ? config.workspace : undefined,
    timeoutMs: typeof config.timeoutMs === "number" ? config.timeoutMs : undefined,
    connectTimeoutMs: typeof config.connectTimeoutMs === "number" ? config.connectTimeoutMs : undefined,
    onTimeout: config.onTimeout === "pause" || config.onTimeout === "kill" ? config.onTimeout : undefined,
    autoResume: typeof config.autoResume === "boolean" ? config.autoResume : undefined,
    network: readNetworkOptions(config.network),
    pausedRetentionMs: readPausedRetentionMs(config.pausedRetentionMs),
    healthProbeTimeoutMs:
      typeof config.healthProbeTimeoutMs === "number" ? config.healthProbeTimeoutMs : undefined,
    daemonReadyTimeoutMs:
      typeof config.daemonReadyTimeoutMs === "number" ? config.daemonReadyTimeoutMs : undefined,
    pollIntervalMs: typeof config.pollIntervalMs === "number" ? config.pollIntervalMs : undefined,
    updateCliOnBoot: typeof config.updateCliOnBoot === "boolean" ? config.updateCliOnBoot : undefined,
    cliVersion: typeof config.cliVersion === "string" ? config.cliVersion : undefined,
    installPackages: Array.isArray(config.installPackages)
      ? config.installPackages.filter((p): p is string => typeof p === "string" && p.length > 0)
      : undefined,
    updateCliTimeoutMs:
      typeof config.updateCliTimeoutMs === "number" ? config.updateCliTimeoutMs : undefined,
    setupCommands: Array.isArray(config.setupCommands)
      ? config.setupCommands.filter((c): c is string => typeof c === "string" && c.length > 0)
      : undefined,
    uploads: readUploads(config.uploads),
    restartDaemon: config.restartDaemon === true ? true : undefined,
    swapMb:
      typeof config.swapMb === "number" && Number.isFinite(config.swapMb) && config.swapMb >= 0
        ? Math.floor(config.swapMb)
        : undefined,
    buildEnv: readBuildEnv(config.buildEnv),
    sessionHolder: typeof config.sessionHolder === "string" ? config.sessionHolder : undefined,
    sessionLabel: typeof config.sessionLabel === "string" ? config.sessionLabel : undefined,
    workspaceSlug: typeof config.workspaceSlug === "string" ? config.workspaceSlug : undefined,
  }
}

/** Longest metadata value written. The e2b SDK types declare no limit for
 *  sandbox metadata; its secret metadata caps keys at 128 bytes and values at
 *  1024, so 128 characters stays well inside either. */
const METADATA_VALUE_MAX = 128

/** One metadata value: single line, trimmed, capped. `undefined` when
 *  nothing is left. */
function metadataValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()
  if (clean === "") return undefined
  return clean.length > METADATA_VALUE_MAX ? clean.slice(0, METADATA_VALUE_MAX) : clean
}

/**
 * The e2b `metadata` stamped on a fresh box, so a sandbox list (the computer
 * console, the orphan gc, `list()` below) can tell who started it:
 *
 * - `tenantId`: the registered workspace slug of the spawn;
 * - `owner`: the agentproto session id (`config.sessionHolder`, falling back
 *   to the `AGENTPROTO_SESSION_ID` this process was spawned with, the same
 *   resolution the computer provider uses for its holder);
 * - `label`: the session label.
 *
 * Each key is omitted when unknown. Only these short identifiers are sent:
 * no env, no paths, no prompt text. `undefined` when none is known.
 */
export function buildSandboxMetadata(
  config: Pick<E2bSandboxConfig, "sessionHolder" | "sessionLabel" | "workspaceSlug">,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  const metadata: Record<string, string> = {}
  const tenantId = metadataValue(config.workspaceSlug)
  const owner = metadataValue(config.sessionHolder ?? env.AGENTPROTO_SESSION_ID)
  const label = metadataValue(config.sessionLabel)
  if (tenantId !== undefined) metadata.tenantId = tenantId
  if (owner !== undefined) metadata.owner = owner
  if (label !== undefined) metadata.label = label
  return Object.keys(metadata).length > 0 ? metadata : undefined
}

/** Validate `config.buildEnv`: `false` disables, an object keeps its valid
 *  `concurrency` / `heapMb` numbers (each dropped when it isn't a finite
 *  number >= 1, exactly how `swapMb` drops an invalid value), anything else
 *  falls back to the computed default. */
function readBuildEnv(value: unknown): E2bSandboxConfig["buildEnv"] {
  if (value === false) return false
  if (typeof value !== "object" || value === null) return undefined
  const source = value as Record<string, unknown>
  const read = (field: unknown): number | undefined =>
    typeof field === "number" && Number.isFinite(field) && field >= 1 ? Math.floor(field) : undefined
  const concurrency = read(source.concurrency)
  const heapMb = read(source.heapMb)
  if (concurrency === undefined && heapMb === undefined) return undefined
  return {
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(heapMb !== undefined ? { heapMb } : {}),
  }
}

const SIZE_NAMES = Object.keys(SIZES) as WorkstationSize[]

/** One `SIZES` entry, widened from the generated literal types. */
interface SizePreset {
  cpuCount: number
  memoryMb: number
  available: boolean
  unavailableReason?: string
  id: string | null
  alias: string
}

function isWorkstationSize(value: string): value is WorkstationSize {
  return Object.hasOwn(SIZES, value)
}

/** Validate `config.size`: absent is fine, anything else must name a preset. */
function readSize(value: unknown): WorkstationSize | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !isWorkstationSize(value)) {
    throw new Error(
      `e2b sandbox: unknown config.size ${JSON.stringify(value)}; valid sizes: ${SIZE_NAMES.join(", ")}`,
    )
  }
  return value
}

/** Environment override for the default e2b template when neither
 *  `config.template` nor `config.size` is set. Accepts an alias or id. */
export const E2B_TEMPLATE_ENV = "AGENTPROTO_E2B_TEMPLATE"

/**
 * The template a spec boots: an explicit `template` wins; else the `size`
 * preset's portable ALIAS (so the boot works on any e2b account/team that
 * published it; the recorded bake is keyed by both alias and id); else
 * `AGENTPROTO_E2B_TEMPLATE` when set; else the bare default ALIAS. A preset
 * e2b refused to create fails with the error e2b returned rather than
 * silently booting a smaller box.
 *
 * Account-scoped e2b template ids are never chosen by default: an id
 * published under another account/team 404s there, while an alias resolves
 * on whichever account owns the API key.
 */
export function resolveTemplate(
  config: Pick<E2bSandboxConfig, "template" | "size">,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (config.template !== undefined) return config.template
  if (config.size !== undefined) {
    const preset: SizePreset = SIZES[config.size]
    if (!preset.available) {
      throw new Error(
        `e2b sandbox: size "${config.size}" (${preset.cpuCount} vCPU / ${preset.memoryMb} MB) is unavailable — e2b refused to create its template: ${preset.unavailableReason ?? "not published"}`,
      )
    }
    return preset.alias || preset.id || DEFAULT_TEMPLATE
  }
  const fromEnv = env[E2B_TEMPLATE_ENV]?.trim()
  if (fromEnv) return fromEnv
  return DEFAULT_TEMPLATE
}

/** Detect e2b's "template not found" (404) across the SDK error shapes:
 *  some calls throw `TemplateNotFoundError`, `Sandbox.create` throws a
 *  `SandboxError` carrying `statusCode: 404`. */
function isTemplateNotFound(err: unknown): boolean {
  if (err instanceof TemplateNotFoundError) return true
  if (typeof err !== "object" || err === null) return false
  const statusCode = (err as { statusCode?: unknown }).statusCode
  const message =
    err instanceof Error
      ? err.message
      : typeof (err as { message?: unknown }).message === "string"
        ? (err as { message: string }).message
        : ""
  return (statusCode === 404 && /template/i.test(message)) || /template\b.*\bnot found/i.test(message)
}

/** Name the missing template and the likely cause: templates and aliases are
 *  scoped to the e2b account/team that owns the API key, so an id/alias
 *  published under another account is invisible here. */
function templateNotFoundError(template: string, cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new Error(
    `e2b sandbox: template "${template}" was not found on this e2b account/team (404). ` +
      "Templates and aliases are scoped to the e2b account/team that owns the API key, so one " +
      "published under a different account/team is invisible here. Publish it on this account " +
      "(see templates/workstation/README.md), or set config.template / " +
      `${E2B_TEMPLATE_ENV} to a template that exists here. Original error: ${detail}`,
    { cause },
  )
}

/** Every published template whose bake is recorded: the channels plus each size. */
const KNOWN_TEMPLATES = { ...TEMPLATES, ...SIZES }

/**
 * Default the on-boot CLI update OFF only for a template whose recorded
 * `baked` block PROVES the image already carries the requested CLI pin —
 * the install would just re-download the same version (90-120s per cold
 * boot, npm registry dependency, and it replaces the template's baked
 * adapters). The gate is on the RECORDED bake, not the template id: an
 * out-of-band bake nobody has verified has `baked.cli: null` and keeps the
 * legacy default of true. A requested cliVersion that differs from the
 * recorded bake also installs. An explicit `updateCliOnBoot` always wins.
 */
export function resolveUpdateCli(
  config: Pick<E2bSandboxConfig, "updateCliOnBoot" | "cliVersion" | "installPackages">,
  template: string,
  templates: { [key: string]: { id: string | null; alias?: string; baked: { cli: string | null } } } = KNOWN_TEMPLATES,
): boolean {
  if (config.updateCliOnBoot !== undefined) return config.updateCliOnBoot
  // Runtime escape hatch: a caller declaring installPackages wants an
  // install to happen — never silently drop them on the skip path.
  if ((config.installPackages?.length ?? 0) > 0) return true
  const baked = Object.values(templates).find(
    entry => (entry.id !== null && entry.id === template) || entry.alias === template,
  )?.baked
  if (!baked || baked.cli === null) return true
  // Recorded bake matches the requested pin (an unset cliVersion means the
  // bake itself is the pin) → nothing to install.
  return config.cliVersion !== undefined && config.cliVersion !== baked.cli
}

/**
 * Probe health, and — if the daemon isn't already up — update the (possibly
 * stale) baked CLI and start it, then re-probe. Shared by `boot` (a fresh
 * template's autostart may not have fired yet) and `connect` (a resumed box
 * may wake with a dead daemon process — see PR3 risk "stale daemon on
 * reconnect"). Throws if the daemon never comes up; the caller decides what
 * happens to the box.
 */
/** The command {@link enableSwap} runs: idempotent (no-op when any swap is
 *  already active) and never failing. */
export function buildSwapCommand(swapMb: number): string {
  return (
    `if [ -z "$(swapon --show --noheadings 2>/dev/null)" ]; then ` +
    `{ sudo fallocate -l ${swapMb}M /swapfile && sudo chmod 600 /swapfile && ` +
    `sudo mkswap /swapfile >/dev/null && sudo swapon /swapfile; } >/dev/null 2>&1 || ` +
    `echo "swap not enabled"; fi`
  )
}

async function enableSwap(sandbox: Sandbox, swapMb: number): Promise<void> {
  if (swapMb <= 0) return
  try {
    await sandbox.commands.run(buildSwapCommand(swapMb), { timeoutMs: SWAP_SETUP_TIMEOUT_MS })
  } catch {
    // best-effort: a box without swap is still a working box
  }
}

/**
 * Build-environment defaults sized to a box. A plain `pnpm build` in a fresh
 * e2b box dies with "JavaScript heap out of memory" long before the RAM is
 * gone: pnpm runs several package builds at once (its own workspace
 * concurrency, one per vCPU by default) and each tsup DTS worker uses Node's
 * DEFAULT heap, while the adapter itself holds hundreds of MB — so the budget
 * has to be split across fewer, smaller workers than Node's 4 GB default
 * assumes:
 *
 * - `concurrency = max(1, min(cpuCount, floor(memoryMb / 3072)))` — at most
 *   one build per ~3 GB of box (8 GB → 2, 4 GB → 1, 2 GB → 1), never more
 *   than the box has CPUs;
 * - `heapMb = clamp(floor(memoryMb * 0.6 / concurrency), 768, 4096)` — each
 *   worker may hold 60% of RAM divided over the workers, floored at Node's
 *   practical minimum and capped well past what the box has (8 GB → 2457,
 *   4 GB → 2457, 2 GB → 1228).
 *
 * Pure: the caller resolves `cpuCount` / `memoryMb` from the boot's size
 * preset (default template = `DEFAULT_SIZE`) or from a one-shot in-box probe
 * for a custom template.
 */
export function buildEnvForBox(box: { cpuCount: number; memoryMb: number }): Record<string, string> {
  const cpuCount = Math.max(1, Math.floor(box.cpuCount))
  const memoryMb = Math.max(1, Math.floor(box.memoryMb))
  const concurrency = Math.max(1, Math.min(cpuCount, Math.floor(memoryMb / 3072)))
  const heapMb = Math.min(4096, Math.max(768, Math.floor((memoryMb * 0.6) / concurrency)))
  return {
    NODE_OPTIONS: `--max-old-space-size=${heapMb}`,
    npm_config_workspace_concurrency: String(concurrency),
    TURBO_CONCURRENCY: String(concurrency),
  }
}

/**
 * Layer the box's build env under the caller's passthrough env — a
 * caller-provided value for the same var ALWAYS wins, because it is an
 * explicit instruction about this specific run:
 *
 * - `NODE_OPTIONS` carrying a `--max-old-space-size` is kept untouched (the
 *   caller sized the heap themselves);
 * - a caller `NODE_OPTIONS` without one gets ours appended (their flags stay,
 *   the box still gets its heap budget);
 * - the two concurrency vars are per-var: caller value wins, ours only fills
 *   the gap.
 */
export function mergeBuildEnv(
  base: Record<string, string> | undefined,
  buildEnv: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = { ...base }
  for (const [key, value] of Object.entries(buildEnv)) {
    if (key === "NODE_OPTIONS") {
      const caller = merged.NODE_OPTIONS
      if (caller === undefined || caller.trim() === "") merged.NODE_OPTIONS = value
      else if (!caller.includes("--max-old-space-size")) merged.NODE_OPTIONS = `${caller} ${value}`
      continue
    }
    if (merged[key] === undefined) merged[key] = value
  }
  return merged
}

/** Lines of the `/etc/profile.d/agentproto-build.sh` snippet: the same
 *  caller-wins rules as {@link mergeBuildEnv}, in shell, because the file is
 *  sourced by processes whose env we never saw (the agent's bash tool, any
 *  command a caller execs with its own env). Values are baked in at write
 *  time, so the script has no dependency on this host process. */
function profileScriptLines(env: Record<string, string>): string[] {
  const heapFlag = env.NODE_OPTIONS ?? ""
  const concurrency = env.npm_config_workspace_concurrency ?? "1"
  const turbo = env.TURBO_CONCURRENCY ?? concurrency
  return [
    "# Written by @agentproto/sandbox-e2b at boot: sizes Node builds to this box.",
    "# A caller-provided value always wins; this only fills the gaps.",
    `if [ -z "\${NODE_OPTIONS:-}" ]; then`,
    `  export NODE_OPTIONS="${heapFlag}"`,
    `else`,
    `  case "$NODE_OPTIONS" in`,
    `    *--max-old-space-size*) ;;`,
    `    *) export NODE_OPTIONS="$NODE_OPTIONS ${heapFlag}" ;;`,
    `  esac`,
    `fi`,
    `: "\${npm_config_workspace_concurrency:=${concurrency}}"`,
    `export npm_config_workspace_concurrency`,
    `: "\${TURBO_CONCURRENCY:=${turbo}}"`,
    `export TURBO_CONCURRENCY`,
  ]
}

/** The command {@link writeBuildEnvProfile} runs: writes the profile snippet
 *  (idempotent — `tee` overwrites) and, so a template whose login shell does
 *  NOT reach `/etc/profile.d` (or an interactive shell) still gets it, appends
 *  an idempotent `source` line to `~/.bashrc`. Never fails: like swap, a box
 *  that cannot write `/etc/profile.d` still boots — the daemon start env
 *  below carries the vars for this boot either way. */
export function buildProfileCommand(env: Record<string, string>): string {
  const script = profileScriptLines(env)
    .map(line => `'${line.replace(/'/g, `'\\''`)}'`)
    .join(" ")
  return (
    `{ printf '%s\\n' ${script} | sudo tee ${PROFILE_ENV_PATH} >/dev/null && ` +
    `{ grep -qF '${PROFILE_SOURCE_LINE}' "$HOME/.bashrc" 2>/dev/null || ` +
    `printf '%s\\n' '${PROFILE_SOURCE_LINE}' >> "$HOME/.bashrc"; }; ` +
    `} || echo "agentproto: build env not written"`
  )
}

async function writeBuildEnvProfile(sandbox: Sandbox, env: Record<string, string>): Promise<void> {
  try {
    await sandbox.commands.run(buildProfileCommand(env), { timeoutMs: BUILD_ENV_SETUP_TIMEOUT_MS })
  } catch {
    // best-effort: a box without a writable /etc/profile.d still boots
  }
}

/** `cpuCount` / `memoryMb` of the box about to run. A resolved size preset
 *  knows them statically; an explicit custom `template` doesn't, so they are
 *  read once from the box itself. A failed/garbled probe falls back to the
 *  default preset rather than skipping the build env — sizing to a known
 *  default is never worse than Node's own 4 GB default heap. */
async function probeBoxSize(sandbox: Sandbox): Promise<{ cpuCount: number; memoryMb: number }> {
  try {
    const result = await sandbox.commands.run("nproc; free -m | awk '/^Mem:/{print $2}'", {
      timeoutMs: BOX_SIZE_PROBE_TIMEOUT_MS,
    })
    const numbers = (result.stdout ?? "")
      .split("\n")
      .map(line => line.trim())
      .filter(line => /^\d+$/.test(line))
    const cpuCount = Number(numbers[0])
    const memoryMb = Number(numbers[1])
    if (cpuCount >= 1 && memoryMb >= 1) return { cpuCount, memoryMb }
  } catch {
    // best-effort — fall back to the default preset below
  }
  const fallback: SizePreset = SIZES[DEFAULT_SIZE]
  return { cpuCount: fallback.cpuCount, memoryMb: fallback.memoryMb }
}

/** Resolve this boot's build env: `null` when `config.buildEnv` is `false`,
 *  otherwise {@link buildEnvForBox} for the resolved size preset (default
 *  template = `DEFAULT_SIZE` preset) or a probed box size, with any
 *  `config.buildEnv` overrides applied on top. */
async function resolveBuildEnv(
  sandbox: Sandbox,
  config: E2bSandboxConfig,
): Promise<Record<string, string> | null> {
  if (config.buildEnv === false) return null
  // An explicit `template` wins over `size` (see resolveTemplate), and its
  // box size isn't recorded anywhere here — probe it instead.
  const preset: SizePreset | undefined =
    config.template !== undefined ? undefined : SIZES[config.size ?? DEFAULT_SIZE]
  const box =
    preset !== undefined
      ? { cpuCount: preset.cpuCount, memoryMb: preset.memoryMb }
      : await probeBoxSize(sandbox)
  const env = buildEnvForBox(box)
  const overrides = typeof config.buildEnv === "object" ? config.buildEnv : undefined
  if (overrides?.concurrency !== undefined) {
    const concurrency = String(overrides.concurrency)
    env.npm_config_workspace_concurrency = concurrency
    env.TURBO_CONCURRENCY = concurrency
  }
  if (overrides?.heapMb !== undefined) env.NODE_OPTIONS = `--max-old-space-size=${overrides.heapMb}`
  return env
}

/** Header e2b's edge requires on a box whose public traffic is closed. */
const TRAFFIC_ACCESS_HEADER = "e2b-traffic-access-token"

/** Edge header for `sandbox`, or `{}` when its public traffic is open. The
 *  value is a credential: it only goes into request headers, never into logs
 *  or error text. */
function trafficHeaders(sandbox: Sandbox): Record<string, string> {
  const t = sandbox.trafficAccessToken
  return typeof t === "string" && t !== "" ? { [TRAFFIC_ACCESS_HEADER]: t } : {}
}

/** `authHeaders` for a booted handle: the daemon bearer (when a token is
 *  known) plus the edge header (when the box's public traffic is closed).
 *  Absent when neither applies. */
function authHeadersFor(
  sandbox: Sandbox,
  token: string | undefined,
): { authHeaders?: Record<string, string> } {
  const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...trafficHeaders(sandbox) }
  return Object.keys(headers).length > 0 ? { authHeaders: headers } : {}
}

type DaemonTokenRead =
  | { status: "found"; token: string }
  | { status: "missing" }
  | { status: "error"; message: string }

async function readDaemonAuthToken(sandbox: Sandbox): Promise<DaemonTokenRead> {
  try {
    const files = (sandbox as { files?: { read?: (path: string, opts?: { format: "text" }) => Promise<string> } }).files
    if (!files?.read) return { status: "error", message: "files.read unavailable" }
    const raw = await files.read(DAEMON_AUTH_TOKEN_PATH, { format: "text" })
    return typeof raw === "string" && raw.trim() !== ""
      ? { status: "found", token: raw.trim() }
      : { status: "missing" }
  } catch (err) {
    const name = err instanceof Error ? err.name : ""
    const status = typeof err === "object" && err !== null && "statusCode" in err
      ? (err as { statusCode?: unknown }).statusCode
      : undefined
    if (name === "FileNotFoundError" || name === "NotFoundError" || status === 404) {
      return { status: "missing" }
    }
    return { status: "error", message: err instanceof Error ? err.message : String(err) }
  }
}

async function writeDaemonAuthToken(
  sandbox: Sandbox,
  token: string,
  env: Record<string, string>,
): Promise<void> {
  const result = await sandbox.commands.run(
    `umask 077; node -e 'const fs=require("fs"),path=require("path");const p=process.env.AGENTPROTO_DAEMON_CONFIG;let j={};if(fs.existsSync(p)){let raw="";try{raw=fs.readFileSync(p,"utf8")}catch(e){console.error("config unreadable: "+e.message);process.exit(3)}if(raw.trim()!==""){try{j=JSON.parse(raw)}catch(e){console.error("config invalid JSON: "+e.message);process.exit(3)}}};j.daemon=Object.assign({},j.daemon,{authToken:process.env.AGENTPROTO_DAEMON_AUTH_TOKEN});fs.mkdirSync(path.dirname(p),{recursive:true,mode:0o700});fs.writeFileSync(p,JSON.stringify(j,null,2),{mode:0o600});fs.chmodSync(p,0o600);fs.writeFileSync(process.env.AGENTPROTO_DAEMON_TOKEN_FILE,process.env.AGENTPROTO_DAEMON_AUTH_TOKEN,{mode:0o600});fs.chmodSync(process.env.AGENTPROTO_DAEMON_TOKEN_FILE,0o600)'`,
    {
      envs: {
        ...env,
        AGENTPROTO_DAEMON_AUTH_TOKEN: token,
        AGENTPROTO_DAEMON_CONFIG: DAEMON_CONFIG_PATH,
        AGENTPROTO_DAEMON_TOKEN_FILE: DAEMON_AUTH_TOKEN_PATH,
      },
    },
  )
  if (result && typeof result === "object" && "exitCode" in result && result.exitCode !== 0) {
    throw new Error(`@agentproto/sandbox-e2b: could not write the daemon auth token file (exit ${String(result.exitCode)})`)
  }
}

async function verifyDaemonAuth(
  host: string,
  token: string,
  timeoutMs: number,
  edge: Record<string, string> = {},
): Promise<"ok" | "ungated" | "wrong-token" | "unknown"> {
  try {
    const noAuth = await fetch(`https://${host}/sessions`, {
      method: "GET",
      headers: edge,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    })
    await noAuth.body?.cancel?.().catch(() => undefined)
    if (typeof noAuth.status !== "number") return "unknown"
    if (noAuth.status >= 200 && noAuth.status < 300) return "ungated"
    if (noAuth.status !== 401) return "unknown"
    const authed = await fetch(`https://${host}/sessions`, {
      method: "GET",
      headers: { ...edge, Authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    })
    await authed.body?.cancel?.().catch(() => undefined)
    if (typeof authed.status !== "number") return "unknown"
    if (authed.status >= 200 && authed.status < 300) return "ok"
    return authed.status === 401 ? "wrong-token" : "unknown"
  } catch {
    return "unknown"
  }
}

async function ensureDaemonHealthy(
  sandbox: Sandbox,
  host: string,
  port: number,
  workspace: string,
  config: E2bSandboxConfig,
  env: Record<string, string>,
  updateCli: boolean,
  behavior: { reattach?: boolean; log?: (line: string) => void } = {},
): Promise<string | undefined> {
  const healthUrl = `https://${host}/health`
  const healthProbeTimeoutMs = config.healthProbeTimeoutMs ?? HEALTH_PROBE_TIMEOUT_MS
  const daemonReadyTimeoutMs = config.daemonReadyTimeoutMs ?? DAEMON_READY_TIMEOUT_MS
  const pollIntervalMs = config.pollIntervalMs ?? POLL_INTERVAL_MS

  const edge = trafficHeaders(sandbox)
  const read = await readDaemonAuthToken(sandbox)
  if (read.status === "error") {
    // Read the token BEFORE any restartDaemon pkill: a transient read failure
    // must never leave the box without a daemon or overwrite a token we could
    // not read.
    throw new Error(`@agentproto/sandbox-e2b: could not read the daemon auth token (${read.message}); daemon left untouched`)
  }
  if (config.restartDaemon) {
    // A template autostart would keep serving the CLI it was baked with; stop
    // it so the daemon started below runs what the setup commands install.
    await sandbox.commands.run(`pkill -f '[a]gentproto serve' || true`, { envs: env })
  }
  let alreadyUp = config.restartDaemon ? false : await probeHealth(healthUrl, healthProbeTimeoutMs, pollIntervalMs, edge)
  let token: string | undefined
  if (read.status === "found") token = read.token
  if (alreadyUp) {
    if (read.status === "missing") {
      if (behavior.reattach) {
        behavior.log?.("@agentproto/sandbox-e2b: reattach found a daemon without a stored auth token; leaving it running so its sessions survive")
        token = undefined
      } else {
        // Missing token file: a template-autostarted or pre-auth daemon is not
        // gated, so replace it with an auth-gated one.
        await sandbox.commands.run(`pkill -f '[a]gentproto serve' || true`, { envs: env })
        alreadyUp = false
      }
    } else if (read.status === "found") {
      const gate = await verifyDaemonAuth(host, read.token, healthProbeTimeoutMs, edge)
      if (gate === "ok") {
        token = read.token
      } else if (gate === "ungated") {
        if (behavior.reattach) {
          behavior.log?.("@agentproto/sandbox-e2b: reattach found an ungated daemon; leaving it running so its sessions survive")
          token = read.token
        } else {
          await sandbox.commands.run(`pkill -f '[a]gentproto serve' || true`, { envs: env })
          alreadyUp = false
        }
      } else if (gate === "wrong-token") {
        throw new Error("@agentproto/sandbox-e2b: the stored daemon auth token does not match the running daemon; daemon left untouched")
      } else {
        // Unproven gate (5xx, timeout, missing status): never reuse the token
        // as if it were verified and never kill the daemon.
        if (behavior.reattach) {
          behavior.log?.("@agentproto/sandbox-e2b: could not verify the daemon auth gate during reattach; leaving it running with the stored token")
          token = read.token
        } else {
          throw new Error("@agentproto/sandbox-e2b: could not verify the daemon auth gate; daemon left untouched")
        }
      }
    }
  }

  if (!alreadyUp && updateCli) {
    // One `npm i -g` for the CLI update AND any caller-declared extras
    // (`installPackages` — typically the adapter about to be spawned). The
    // CLI update alone replaces the global install and LOSES template-baked
    // adapters, so the two must land in the same invocation. Extras are
    // single-quoted (with any quote chars stripped) since they arrive from
    // caller-authored spec config.
    const extras = (config.installPackages ?? [])
      .map(spec => ` '${spec.replace(/'/g, "")}'`)
      .join("")
    const cli = `@agentproto/cli@${config.cliVersion ?? "latest"}`
    await sandbox.commands.run(`sudo npm i -g ${cli}${extras}`, {
      envs: env,
      timeoutMs: config.updateCliTimeoutMs ?? UPDATE_CLI_TIMEOUT_MS,
    })
  }
  // Caller-declared provision hooks — host-executed after the npm install and
  // before the agent gets control. Kept generic (no policy here); the ts layer
  // uses this to install a commit-msg hook that strips AI-attribution trailers.
  // Runs regardless of `alreadyUp`: the workstation template MAY autostart the
  // daemon (module doc above), and a caller-declared hook install must still
  // land on that path — callers rely on `setupCommands` entries being
  // idempotent so re-running them against an already-provisioned box is safe.
  for (const command of config.setupCommands ?? []) {
    try {
      // Setup/provision commands (npm installs, uploads-driven installs) can
      // take well over E2B's default 60s command timeout; disable it so a
      // slow but healthy install isn't killed mid-way.
      await sandbox.commands.run(command, { envs: env, timeoutMs: 0 })
    } catch (err) {
      // Name the failing hook and its output: a bare "exit status 1" tells
      // the caller nothing about which provision step broke or why.
      if (err instanceof CommandExitError) {
        const output = `${err.stderr ?? ""}\n${err.stdout ?? ""}`.trim().split("\n").slice(-5).join(" | ")
        throw new Error(`setup command failed (exit ${err.exitCode}): ${command.slice(0, 120)}: ${output.slice(-600)}`)
      }
      throw err
    }
  }

  // The workstation template MAY autostart the daemon (module doc above).
  // When the probe finds it already up, this provider never issues the start
  // command, so the merged build env in `env` does NOT reach that daemon — it
  // inherited the template's own environment at ITS start, and adapters it
  // already spawned inherited that too. What still covers this path is the
  // `/etc/profile.d/agentproto-build.sh` file written at boot: every command
  // run in the box afterwards (this provider's, a caller's `exec`, and the
  // box agent's bash tool — e2b starts them all as `/bin/bash -l -c`, a login
  // shell that sources `/etc/profile.d/*.sh`) picks the vars up, with the
  // caller's own value winning. Only the already-running daemon process and
  // its direct children keep the template's env until they are restarted.
  const sharedWithEdge = (t: string | undefined): boolean =>
    t !== undefined && t !== "" && t === sandbox.trafficAccessToken
  if (alreadyUp) {
    if (sharedWithEdge(token)) {
      // The daemon keeps running (its sessions survive), so its token cannot
      // change here; it will be replaced the next time the daemon restarts.
      behavior.log?.(
        "@agentproto/sandbox-e2b: this box's daemon token equals its traffic-access token (created before the two were separated); it is replaced the next time the daemon is restarted",
      )
    }
    return token
  }

  // Always an independent random secret: the edge traffic token gates the
  // box's public URL, the daemon token gates the daemon, and one must never
  // unlock the other. A stored token is kept, unless it equals the traffic
  // token: the daemon is being (re)started anyway, so it is replaced.
  if (!token || sharedWithEdge(token)) token = randomBytes(32).toString("hex")
  await writeDaemonAuthToken(sandbox, token, env)

  // Start the daemon in the background and KEEP THE HANDLE. Its stdout/stderr
  // accumulate on the handle, and `probeHealthOrExit` races the health poll
  // against the process's own exit: if the daemon dies during boot (e.g. it
  // crashes loading a baked adapter on a broken image) we fail fast with its
  // captured output instead of blocking the caller for the whole readiness
  // window. See PR fix (2026-09-05): a boot that can't become healthy must
  // fail fast with the box's daemon output, never hang the HTTP/MCP call.
  const serve = await sandbox.commands.run(
    `agentproto serve --port ${port} --bind 0.0.0.0 --workspace ${shellQuote(workspace)} --allow-origin ${shellQuote(`https://${host}`)}`,
    // timeoutMs: 0 disables e2b's per-command timeout — which DEFAULTS TO 60
    // SECONDS and applies to `background: true` commands too, silently
    // SIGKILLing the daemon one minute after boot. That was the root cause of
    // every long agent turn dying with "sandbox is running but port is not
    // open" (502) / `MCP error -32001` while short (<60s) probe turns passed
    // — verified live: the daemon's port went dead at exactly serve+60s with
    // the VM healthy and memory flat. The daemon must live as long as the
    // SANDBOX (lifetime cap above), not as long as a shell command.
    { background: true, envs: env, timeoutMs: 0 },
  )
  const outcome = await probeHealthOrExit(healthUrl, serve, daemonReadyTimeoutMs, pollIntervalMs, edge)
  if (!outcome.healthy) {
    // Deliberately do NOT kill the box here — `boot` owns that cleanup (and
    // `connect` keeps the box) so EVERY failure path (a throwing npm install, a
    // failing setup hook, or this one) goes through a single place and can never
    // leak a running, session-less box (observed live 2026-09-05: the daemon
    // gave up but the box kept running with no session record).
    const detail = boxDaemonOutput(serve)
    throw new Error(
      `@agentproto/sandbox-e2b: agentproto daemon did not become healthy at ${healthUrl} ` +
        `within ${daemonReadyTimeoutMs}ms (sandbox ${sandbox.sandboxId})` +
        `${outcome.exited ? " — the box daemon process exited during boot" : ""}.` +
        `${detail ? `\n--- box daemon output ---\n${detail}` : ""}`,
    )
  }
  return token
}

/** Wrap a healthy sandbox handle into the `BootedSandbox` shape common to
 *  `boot` and `connect`. `pause()` always keeps the full memory snapshot
 *  (`keepMemory: true`, the SDK default) — a filesystem-only pause would
 *  cold-boot the box on resume, dropping the running agentproto daemon and
 *  any open connections (PR3 risk "e2b pause loses in-memory state").
 *
 *  `extraPorts` (from `spec.extraPorts`) are resolved eagerly at boot time
 *  into the returned `ports` map (port → `https://<getHost(port)>`).
 *  `expose(port)` works for any port — not just pre-declared ones — so
 *  callers can also expose ports lazily after boot. */
function toBootedSandbox(
  sandbox: Awaited<ReturnType<typeof Sandbox.create>>,
  host: string,
  token: string | undefined,
  extraPorts: number[] | undefined,
  lifetimeMs: number,
): BootedSandbox {
  const ports: Record<number, string> = {}
  for (const port of extraPorts ?? []) {
    ports[port] = `https://${sandbox.getHost(port)}`
  }
  return {
    mcpUrl: `https://${host}/mcp`,
    sandboxId: sandbox.sandboxId,
    lifetimeMs,
    ...(token ? { token } : {}),
    ...authHeadersFor(sandbox, token),
    ...(Object.keys(ports).length > 0 ? { ports } : {}),
    expose(port: number): Promise<{ url: string }> {
      return Promise.resolve({ url: `https://${sandbox.getHost(port)}` })
    },
    async stop(): Promise<void> {
      await sandbox.kill()
    },
    async pause(): Promise<void> {
      await sandbox.pause({ keepMemory: true })
    },
    /** Re-arm the box's remaining lifetime to `ms` from now — the same SDK
     *  call `connect()` already uses to re-arm a resumed box's deadline
     *  (see module docs above), exposed so a host can extend it again on
     *  detach or during activity without a full reconnect. Clamped to the
     *  account cap so a renewal never throws on it. */
    async extendTimeout(ms: number): Promise<void> {
      await sandbox.setTimeout(Math.min(ms, MAX_SANDBOX_TIMEOUT_MS))
    },
    /**
     * Run ONE command inside the box (e2b `sandbox.commands.run`, foreground)
     * and return its exit code + captured streams. A NON-ZERO exit is a
     * RESULT here, not a rejection: the SDK throws `CommandExitError` carrying
     * the same `exitCode`/`stdout`/`stderr`, so this unwraps it into the
     * result shape the runtime's `sandbox_exec` tool reports verbatim.
     * Everything else (the SDK's own TimeoutError when `opts.timeoutMs`
     * elapses, transport errors, envd being down) propagates — the caller
     * turns a throw into a failed exec.
     */
    async exec(opts: SandboxExecOpts): Promise<SandboxExecResult> {
      const startedAt = Date.now()
      const envs = opts.githubEgress
        ? { ...opts.env, ...await egressCredentials.processEnvironment(sandbox.sandboxId) }
        : opts.env
      try {
        const result = await sandbox.commands.run(opts.command, {
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
          ...(envs !== undefined ? { envs } : {}),
          // e2b's per-command timeout DEFAULTS TO 60 SECONDS: an omitted
          // timeoutMs would SIGKILL any real test run after one minute. 0
          // disables it, so the command lives as long as the box (lifetime
          // cap above) unless the caller sets its own bound.
          timeoutMs: opts.timeoutMs ?? 0,
        })
        return {
          exitCode: result.exitCode,
          stdout: scrubEgressPlaceholders(result.stdout ?? ""),
          stderr: scrubEgressPlaceholders(result.stderr ?? ""),
          durationMs: Date.now() - startedAt,
        }
      } catch (err) {
        if (err instanceof CommandExitError) {
          return {
            exitCode: err.exitCode,
            stdout: scrubEgressPlaceholders(err.stdout ?? ""),
            stderr: scrubEgressPlaceholders(err.stderr ?? ""),
            durationMs: Date.now() - startedAt,
          }
        }
        // The SDK echoes the whole shelled command in its error message
        // (`error starting process '/bin/bash -l -c <command>'`): cut it down so
        // a 9 KB script is not dumped and a secret inlined in it does not leak.
        if (err instanceof Error) {
          const scrubbed = scrubEgressPlaceholders(scrubCommandFromMessage(err.message, opts.command))
          if (scrubbed !== err.message) {
            const wrapped = new Error(scrubbed)
            wrapped.name = err.name
            throw wrapped
          }
        }
        throw err
      }
    },
    async readFile(path: string): Promise<Uint8Array> {
      return sandbox.files.read(path, { format: "bytes", requestTimeoutMs: READ_FILE_TIMEOUT_MS })
    },
    async writeFile(path: string, data: Uint8Array): Promise<void> {
      // `data` is copied into a fresh ArrayBuffer: the SDK accepts ArrayBuffer,
      // not a (possibly offset) Uint8Array view.
      const copy = new Uint8Array(data.byteLength)
      copy.set(data)
      await sandbox.files.write(path, copy.buffer, { requestTimeoutMs: READ_FILE_TIMEOUT_MS })
    },
  }
}

/**
 * The e2b `lifecycle.onTimeout` for a fresh boot. Defaults to `"pause"`, so a
 * forgotten box keeps its state instead of being wiped (e2b's own default is
 * `kill`, measured 2026-10-15; a paused box is not billed and holds no
 * concurrency slot). An explicit `config.onTimeout` overrides it. A paused box
 * is kept until it is killed unless a retention is set, so every `"pause"` boot
 * also carries {@link resolvePausedRetentionMs}.
 */
function resolveOnTimeout(config: E2bSandboxConfig): "pause" | "kill" {
  return config.onTimeout ?? "pause"
}

/**
 * The e2b `lifecycle.pausedRetentionMs` for a fresh boot — how long the box may
 * sit paused and unused before e2b deletes it — or `undefined` when there is
 * nothing to set. A box created with `onTimeout: "kill"` never pauses, so the
 * option does not apply to it; `config.pausedRetentionMs: null` asks e2b to
 * keep paused boxes until they are killed, which is e2b's default and this
 * provider's behaviour before the option existed.
 *
 * Otherwise `config.pausedRetentionMs`, else {@link DEFAULT_PAUSED_RETENTION_MS}.
 * The value is checked against e2b's own bounds — a whole number of seconds,
 * 1 hour to 100 years — and a bad one fails the boot with the accepted range.
 * Quietly retaining forever is exactly the accumulation this option exists to
 * stop, so a typo must not degrade into "no retention".
 */
function resolvePausedRetentionMs(
  config: E2bSandboxConfig,
  onTimeout: "pause" | "kill",
): number | undefined {
  if (onTimeout !== "pause") return undefined
  if (config.pausedRetentionMs === null) return undefined
  const value = config.pausedRetentionMs ?? DEFAULT_PAUSED_RETENTION_MS
  if (!Number.isInteger(value) || value % 1_000 !== 0) {
    throw new Error(
      `e2b sandbox: config.pausedRetentionMs must be a whole number of seconds ` +
        `(e2b wants milliseconds on a second boundary), got ${value}`,
    )
  }
  if (value < MIN_PAUSED_RETENTION_MS || value > MAX_PAUSED_RETENTION_MS) {
    throw new Error(
      `e2b sandbox: config.pausedRetentionMs must be between ${MIN_PAUSED_RETENTION_MS} ms ` +
        `(1 hour) and ${MAX_PAUSED_RETENTION_MS} ms (100 years), e2b's paused-retention ` +
        `bounds, got ${value}; use null to keep paused boxes indefinitely`,
    )
  }
  return value
}

/** The lifetime `connect()` re-arms on a resumed box: `connectTimeoutMs`,
 *  else the boot `timeoutMs`, else {@link DEFAULT_SANDBOX_TIMEOUT_MS}. */
function resolveConnectTimeoutMs(config: E2bSandboxConfig): number {
  return config.connectTimeoutMs ?? config.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS
}

/** `files.read` defaults to a 60s request timeout, too short for the largest
 *  bundle the delivery path will pull (50 MiB) over a slow link. */
const READ_FILE_TIMEOUT_MS = 5 * 60_000

/**
 * EUR cost model for e2b boxes. The defaults are the W0 e2b numbers from
 * `projects/computer/CONTRACT-SCALE.md:147-151`; every field can be
 * overridden through the `AGENTPROTO_E2B_PRICING` env var (JSON with
 * `usdPerVcpuHour`, `usdPerGibHour`, `eurPerUsd`).
 *
 * Cost is ESTIMATED: e2b reports the box's CPU/RAM and its started/expiry
 * times, not its actual billed usage, so the window is derived from the
 * allocated size over the active interval. An override that is absent,
 * malformed or missing a field is UNKNOWN pricing, never a guess: the
 * producer then reports `costEur: null` instead of `0`.
 */
export interface E2bPricing {
  usdPerVcpuHour: number
  usdPerGibHour: number
  eurPerUsd: number
}

/** W0 e2b prices, `CONTRACT-SCALE.md:147-151`. */
export const DEFAULT_E2B_PRICING: Readonly<E2bPricing> = {
  usdPerVcpuHour: 0.0504,
  usdPerGibHour: 0.0162,
  eurPerUsd: 0.92,
}

/**
 * Resolve the EUR e2b pricing table: the W0 defaults when
 * `AGENTPROTO_E2B_PRICING` is unset, the parsed override when every field is
 * a finite non-negative number, and `null` (unknown, so callers report
 * `costEur: null`) when the override cannot be trusted.
 */
export function resolveE2bPricing(env: NodeJS.ProcessEnv = process.env): E2bPricing | null {
  const raw = env.AGENTPROTO_E2B_PRICING
  if (raw === undefined || raw.trim() === "") return { ...DEFAULT_E2B_PRICING }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== "object" || parsed === null) return null
  const source = parsed as Record<string, unknown>
  const field = (key: keyof E2bPricing): number | null => {
    const value = source[key]
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
  }
  const usdPerVcpuHour = field("usdPerVcpuHour")
  const usdPerGibHour = field("usdPerGibHour")
  const eurPerUsd = field("eurPerUsd")
  if (usdPerVcpuHour === null || usdPerGibHour === null || eurPerUsd === null) return null
  return { usdPerVcpuHour, usdPerGibHour, eurPerUsd }
}

/** Estimated cost of `vcpuSec`/`gibSec` at `pricing`, or `null` when unknown. */
function e2bCostEur(
  vcpuSec: number,
  gibSec: number,
  pricing: E2bPricing | null,
): number | null {
  if (pricing === null) return null
  return (
    (vcpuSec / 3600) * pricing.usdPerVcpuHour * pricing.eurPerUsd +
    (gibSec / 3600) * pricing.usdPerGibHour * pricing.eurPerUsd
  )
}

/** ISO-8601 for an SDK `Date`, or `undefined` when the SDK never set it. */
function isoOrUndefined(value: Date | undefined): string | undefined {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : undefined
}

/** A non-empty string metadata value written by {@link buildSandboxMetadata},
 *  or `undefined` (a box booted before that, or by another client). */
function readMetadata(info: SandboxInfo, key: "tenantId" | "owner" | "label"): string | undefined {
  const value = (info.metadata as Record<string, unknown> | undefined)?.[key]
  return typeof value === "string" && value !== "" ? value : undefined
}

/**
 * Map one e2b control-plane `SandboxInfo` onto the unified `SandboxBox`.
 * A paused box is listed too: the account still holds it (and its RAM
 * snapshot), so it is exactly what the orphan gc must see, even though e2b
 * does not bill paused time. Ownership comes from the metadata stamped at
 * boot ({@link buildSandboxMetadata}); a box without it leaves
 * `tenantId`/`owner`/`label` absent. `endUser` is never known.
 */
function toSandboxBox(info: SandboxInfo): SandboxBox {
  const createdAt = isoOrUndefined(info.startedAt)
  const tenantId = readMetadata(info, "tenantId")
  const owner = readMetadata(info, "owner")
  const label = readMetadata(info, "label")
  return {
    id: info.sandboxId,
    provider: "e2b",
    ...(info.state !== undefined ? { state: String(info.state) } : {}),
    ...(tenantId !== undefined ? { tenantId } : {}),
    ...(owner !== undefined ? { owner } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(Number.isFinite(info.cpuCount) ? { cpus: info.cpuCount } : {}),
    ...(Number.isFinite(info.memoryMB) ? { memoryMiB: info.memoryMB } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  }
}

/** Keep only the fields `SandboxProviderBox` declares, for the orphan gc's
 *  thin view of the same `list()` mapping. */
function toProviderBox(box: SandboxBox): SandboxProviderBox {
  return {
    id: box.id,
    ...(box.state !== undefined ? { state: box.state } : {}),
    ...(box.owner !== undefined ? { owner: box.owner } : {}),
    ...(box.sessions !== undefined ? { sessions: box.sessions } : {}),
    ...(box.memoryMiB !== undefined ? { memoryMiB: box.memoryMiB } : {}),
    ...(box.createdAt !== undefined ? { createdAt: box.createdAt } : {}),
  }
}

/** One page-at-a-time read of `Sandbox.list()`, which by default includes
 *  both `running` and `paused` boxes. */
async function listSandboxInfos(): Promise<SandboxInfo[]> {
  const infos: SandboxInfo[] = []
  const paginator = Sandbox.list({ apiKey: process.env.E2B_API_KEY })
  while (paginator.hasNext) {
    infos.push(...(await paginator.nextItems()))
  }
  return infos
}

/** Clamp `[startMs, endMs]` to `[fromMs, toMs]`, returning null when empty. */
function clampInterval(
  startMs: number | undefined,
  endMs: number,
  fromMs: number,
  toMs: number,
): { fromMs: number; toMs: number } | null {
  if (startMs === undefined) return null
  const start = Math.max(startMs, fromMs)
  const end = Math.min(endMs, toMs)
  return end > start ? { fromMs: start, toMs: end } : null
}

/** Settle like `work`, or reject as soon as `signal` aborts, so a cancelled
 *  boot reclaims its box without waiting out the current phase. */
function orBootCancelled<T>(work: () => Promise<T>, signal: AbortSignal | undefined, sandboxId: string): Promise<T> {
  if (!signal) return work()
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new SandboxBootCancelledError("sandbox boot cancelled", sandboxId))
    if (signal.aborted) return onAbort()
    signal.addEventListener("abort", onAbort, { once: true })
    work().then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

/** `e2bSandboxProvider.boot`/`.connect` — see module docs. */
const egressCredentials = createE2bEgressCredentials()

export const e2bSandboxProvider: SandboxProvider = {
  egressCredentials,
  async boot(spec: SandboxSpec, opts: SandboxBootOpts): Promise<BootedSandbox> {
    const retained = spec.config?.retain === true
    const config = readE2bConfig(spec)
    const template = resolveTemplate(config)
    const port = config.port ?? DEFAULT_PORT
    const workspace = config.workspace ?? DEFAULT_WORKSPACE

    if (retained && config.onTimeout !== undefined && config.onTimeout !== "pause") {
      throw new Error('e2b sandbox: config.retain conflicts with config.onTimeout: "kill" (retained boxes must pause)')
    }
    if (retained && config.pausedRetentionMs !== undefined) {
      throw new Error("e2b sandbox: config.retain conflicts with config.pausedRetentionMs (retained boxes have no paused expiry)")
    }
    const onTimeout = retained ? "pause" : resolveOnTimeout(config)
    if (config.autoResume && onTimeout !== "pause") {
      throw new Error('e2b sandbox: config.autoResume requires onTimeout: "pause"')
    }
    const pausedRetentionMs = retained ? undefined : resolvePausedRetentionMs(config, onTimeout)
    const metadata = buildSandboxMetadata(config)
    if (opts.signal?.aborted) throw new SandboxBootCancelledError()
    const sandbox = await Sandbox.create(template, {
      apiKey: process.env.E2B_API_KEY,
      envs: opts.env,
      timeoutMs: config.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS,
      lifecycle: {
        onTimeout,
        ...(config.autoResume !== undefined ? { autoResume: config.autoResume } : {}),
        ...(pausedRetentionMs !== undefined ? { pausedRetentionMs } : {}),
      },
      ...(config.network ? { network: config.network } : {}),
      ...(metadata ? { metadata } : {}),
    }).catch((err: unknown) => {
      if (isTemplateNotFound(err)) throw templateNotFoundError(template, err)
      throw err
    })

    // Once the VM exists, EVERY failure after this point must reclaim it —
    // a slow/failed `npm i -g`, a throwing setup hook, or a daemon that never
    // becomes healthy. Otherwise the caller's request (which may have already
    // timed out and walked away) leaves a running, session-less box behind
    // (observed live 2026-09-05, six leaked boxes). This single catch is the
    // only owner of that cleanup — `ensureDaemonHealthy` never kills.
    try {
      if (!config.network) await egressCredentials.recordDefaultNetwork(sandbox.sandboxId).catch(() => undefined)
      await egressCredentials.prepareResumedSandbox(sandbox.sandboxId, sandbox.sandboxId)
      if (retained) opts.onRetainedSandboxCreated?.(sandbox.sandboxId)
      return await orBootCancelled(async () => {
        const host = sandbox.getHost(port)
        if (config.uploads) await uploadFiles(sandbox, config.uploads)
        await enableSwap(sandbox, config.swapMb ?? DEFAULT_SWAP_MB)
        // Size Node builds to this box and ship it BOTH ways: a profile.d file
        // (covers every login-shell command run from here on, bash tool
        // included) and the env handed to `ensureDaemonHealthy` below, which
        // lands on the npm install, the setup hooks and — load-bearing for the
        // agent — the daemon start, so the daemon and every adapter it spawns
        // inherit it.
        const buildEnv = await resolveBuildEnv(sandbox, config)
        if (buildEnv !== null) await writeBuildEnvProfile(sandbox, buildEnv)
        const env = buildEnv !== null ? mergeBuildEnv(opts.env, buildEnv) : opts.env
        const daemonToken = await ensureDaemonHealthy(
          sandbox,
          host,
          port,
          workspace,
          config,
          env,
          resolveUpdateCli(config, template),
          { ...(opts.log ? { log: opts.log } : {}) },
        )
        return toBootedSandbox(
          sandbox,
          host,
          daemonToken,
          spec.extraPorts,
          config.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS,
        )
      }, opts.signal, sandbox.sandboxId)
    } catch (err) {
      if (retained) {
        const pauseFailed = await sandbox.pause({ keepMemory: true }).then(() => false, () => true)
        // Preserve the original error object (name, sandboxId, provider, code)
        // so callers such as the cancelled-boot path keep their contract.
        const out = err instanceof Error
          ? err
          : new Error(`Retained sandbox "${sandbox.sandboxId}": ${String(err)}`, { cause: err })
        if (err instanceof Error) {
          try {
            Object.defineProperty(out, "message", {
              value: `Retained sandbox "${sandbox.sandboxId}": ${err.message}`,
              configurable: true,
            })
          } catch {
            // non-writable/frozen error: still rethrow the original object
          }
        }
        if (pauseFailed) {
          try { Object.defineProperty(out, "retainedPauseFailed", { value: true, configurable: true }) } catch {}
        }
        throw out
      }
      await sandbox.kill().catch(() => undefined)
      throw err
    }
  },

  async protectFromExpiry(sandboxId: string): Promise<string | undefined> {
    const opts = { apiKey: process.env.E2B_API_KEY }
    // E2B's paused-retention update also resets the active run deadline
    // (~1h from the call). Save it and restore the original endAt so
    // protecting a running box never shortens its lifetime.
    const before = await Sandbox.getInfo(sandboxId, opts).catch(() => undefined)
    const originalEndAt = before?.endAt ? Date.parse(String(before.endAt)) : Number.NaN
    await Sandbox.setPausedRetention(sandboxId, null, opts)
    if (before?.state !== "paused" && Number.isFinite(originalEndAt)) {
      const remainingMs = originalEndAt - Date.now()
      if (remainingMs > 0) await Sandbox.setTimeout(sandboxId, remainingMs, opts).catch(() => undefined)
    }
    const info = await Sandbox.getInfo(sandboxId, opts)
    if (info.lifecycle?.onTimeout !== "pause") {
      return "Paused expiry was removed. E2B cannot change the run-timeout action here. Verify that it is set to pause. A kill action can still delete this box at its run deadline."
    }
    return undefined
  },

  async connect(sandboxId: string, spec: SandboxSpec, opts: SandboxBootOpts): Promise<BootedSandbox> {
    const config = readE2bConfig(spec)
    // A resumed box keeps its original template — resolve against the
    // configured template the same way `boot` does, before touching the box.
    const template = resolveTemplate(config)
    const port = config.port ?? DEFAULT_PORT
    const workspace = config.workspace ?? DEFAULT_WORKSPACE

    // Read state AND the deadline BEFORE connecting: if the SDK ever sets a
    // timeout on connect, or if the box already carries an extended deadline
    // (e.g. extendTimeout), it has to be observed before the connect call.
    // A failed read is the current behavior, never a failed connect.
    const observation = await observeBeforeConnect(sandboxId)
    let sandbox
    try {
      sandbox = await Sandbox.connect(sandboxId, { apiKey: process.env.E2B_API_KEY })
    } catch (err) {
      // A vanished box must surface as the portability sentinel, not a raw
      // SDK error — the reconnect path (session-spawn) and the ledger rely
      // on `isSandboxBoxGoneError` to flip the ledger row to "gone" instead
      // of leaving a phantom paused/connected entry advertising an app URL.
      if (err instanceof SandboxNotFoundError) throw new SandboxBoxGoneError(sandboxId, err)
      throw err
    }

    // Unlike `boot`, this call did not create the box, and it may hold work
    // nobody has recovered yet: a failure here NEVER destroys it.
    const requestedLifetimeMs = resolveConnectTimeoutMs(config)
    const arm = resolveConnectArm(observation, requestedLifetimeMs, Date.now())
    try {
      // A resumed/paused box keeps its ORIGINAL lifetime deadline — re-arm it
      // so the reconnected session isn't reaped mid-turn (same 5-minute-default
      // trap as `boot`, see DEFAULT_SANDBOX_TIMEOUT_MS). A running box is only
      // re-armed when that extends its observed `endAt`: a reconnect may
      // prolong a deadline, never shorten one that was pushed further out
      // (e.g. by `extendTimeout`). `config.connectTimeoutMs` can give
      // reconnects a shorter runway; it falls back to the boot lifetime.
      // Paused retention survives resume. E2B restarts its clock when a run
      // ends, and reconnect leaves the stored setting alone.
      if (arm.armTimeout) await sandbox.setTimeout(requestedLifetimeMs)
      const needsEgressTrust = await egressCredentials.prepareResumedSandbox(sandboxId, sandbox.sandboxId)
      if (needsEgressTrust) {
        await checkGithubNodeReachability((command, options) => sandbox.commands.run(command, options))
      }
      const host = sandbox.getHost(port)
      // Not re-run on connect: the profile.d file (and the swap file) written
      // at boot survive on the resumed box — same contract as `enableSwap`.
      // The build env is still resolved and merged, so a daemon this
      // reconnect has to (re)start, and any setup hook it runs, get the same
      // env a fresh boot would give them.
      const buildEnv = await resolveBuildEnv(sandbox, config)
      const baseEnv = buildEnv !== null ? mergeBuildEnv(opts.env, buildEnv) : opts.env
      const env = needsEgressTrust ? { ...baseEnv, ...nodeTrustEnv } : baseEnv
      const daemonToken = await ensureDaemonHealthy(
        sandbox,
        host,
        port,
        workspace,
        config,
        env,
        resolveUpdateCli(config, template),
        {
          ...(opts.reattach ? { reattach: true } : {}),
          ...(opts.log ? { log: opts.log } : {}),
        },
      )
      return finishConnect(sandbox, host, opts, spec, arm.lifetimeMs, daemonToken)
    } catch (err) {
      throw await failedConnectError(
        sandbox,
        sandboxId,
        observation.wasPaused,
        arm.lifetimeMs,
        err,
      )
    }
  },

  async connectForExec(sandboxId: string, spec: SandboxSpec, opts: SandboxBootOpts): Promise<BootedSandbox> {
    void opts
    const config = readE2bConfig(spec)
    const port = config.port ?? DEFAULT_PORT
    const lifetimeMs = config.connectTimeoutMs ?? config.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS
    const observation = await observeBeforeConnect(sandboxId)
    let sandbox
    try {
      sandbox = await Sandbox.connect(sandboxId, {
        apiKey: process.env.E2B_API_KEY,
        timeoutMs: lifetimeMs,
      })
    } catch (err) {
      if (err instanceof SandboxNotFoundError) throw new SandboxBoxGoneError(sandboxId, err)
      throw err
    }
    const needsEgressTrust = await egressCredentials.prepareResumedSandbox(sandboxId, sandbox.sandboxId)
    if (needsEgressTrust && observation.wasPaused !== false) {
      await checkGithubNodeReachability((command, options) => sandbox.commands.run(command, options))
    }
    const host = sandbox.getHost(port)
    const base = toBootedSandbox(sandbox, host, undefined, spec.extraPorts, lifetimeMs)
    return { ...base, stop: async () => {} }
  },

  /**
   * Poll the provider control plane (`GET /sandboxes/:id` via the SDK's
   * `Sandbox.getInfo`) — cheap (one authed HTTP call, no box contact),
   * exactly the liveness signal a vanished box needs while the session
   * descriptor and ledger still say paused/connected. `{alive:false}` on
   * e2b's 404 ("Sandbox Not Found"); rethrows anything else so callers
   * read "check failed", never "box died". NOTE (operator guidance): e2b
   * also offers sandbox lifecycle webhooks, which would push death instead
   * of forcing a poll — the SDK in-tree exposes no webhook/event API, so
   * polling stays the implemented probe; switch to (or augment with) the
   * webhook if/when the SDK surfaces one.
   */
  async probe(sandboxId: string): Promise<SandboxProbeResult> {
    try {
      const info = await Sandbox.getInfo(sandboxId, { apiKey: process.env.E2B_API_KEY })
      const state = info.state !== undefined ? String(info.state) : undefined
      const status = state === "running" || state === "paused" ? state : undefined
      const onTimeout = info.lifecycle?.onTimeout
      return {
        alive: true,
        ...(status !== undefined ? { status } : {}),
        ...(state !== undefined ? { state } : {}),
        ...(status === "running" && info.endAt instanceof Date
          ? { endsAt: info.endAt.toISOString() }
          : {}),
        ...(onTimeout === "pause" || onTimeout === "kill" ? { onTimeout } : {}),
        ...(typeof info.lifecycle?.autoResume === "boolean"
          ? { autoResume: info.lifecycle.autoResume }
          : {}),
      }
    } catch (err) {
      if (err instanceof SandboxNotFoundError) return { alive: false, status: "gone" }
      throw err
    }
  },

  /**
   * Destroy the sandbox through its control plane — no `connect()`, so an
   * already-dead or paused box is reaped without touching its state. An
   * already-gone id is success (the box this was asked to remove doesn't
   * exist; the SIDE EFFECTS of removing it — the slot freed — are achieved).
   */
  async remove(sandboxId: string): Promise<void> {
    try {
      await Sandbox.kill(sandboxId, { apiKey: process.env.E2B_API_KEY })
    } catch (err) {
      if (err instanceof SandboxNotFoundError) return
      throw err
    }
  },

  /** Pause through the control plane, without `connect()`: no daemon has to
   *  be healthy and a paused box is not woken. Already paused is success. */
  async pause(sandboxId: string): Promise<void> {
    try {
      await Sandbox.pause(sandboxId, { apiKey: process.env.E2B_API_KEY, keepMemory: true })
    } catch (err) {
      if (err instanceof SandboxNotFoundError) throw new SandboxBoxGoneError(sandboxId, err)
      throw err
    }
  },

  /**
   * Every box the e2b account still holds, running AND paused (a paused box
   * still exists and holds its RAM snapshot, so the orphan gc must see it;
   * e2b does not bill paused time). One `Sandbox.list()` read, all pages
   * followed. The SDK is only touched when this method (or `usage`, which
   * shares the read) is called.
   */
  async list(): Promise<SandboxBox[]> {
    return (await listSandboxInfos()).map(toSandboxBox)
  },

  /**
   * Thin `SandboxProviderBox` view of the same control-plane read `list()`
   * performs, for the orphan-box gc. A paused box is included: e2b keeps it
   * (and its RAM snapshot), so it is exactly what the gc must see.
   */
  async listBoxes(): Promise<SandboxProviderBox[]> {
    return (await listSandboxInfos()).map(toSandboxBox).map(toProviderBox)
  },

  /**
   * ESTIMATED usage windows derived from the same control-plane inventory:
   * e2b exposes `startedAt`/`endAt`/`cpuCount`/`memoryMB`, not a billing
   * ledger, so one window is produced per box over the active interval
   * `[startedAt, min(endAt, now)]` clamped to `[from, to]`. A box with no
   * overlap is omitted.
   *
   * This is a live inventory estimate, not a billing history: e2b only
   * lists boxes it still holds, so a killed box's past usage is gone. The
   * fleet ledger is the record.
   *
   * Paused boxes are excluded: e2b stops billing the moment a box is paused,
   * and `SandboxInfo` carries no pause timestamp (only `startedAt`/`endAt`)
   * from which a billable interval could be derived. Listing them remains
   * correct for inventory/gc, just not for cost.
   *
   * `tenantId` is the box's `tenantId` metadata (stamped at boot, see
   * {@link buildSandboxMetadata}), else the literal `"unknown"`: inventing a
   * tenant would misattribute the cost. An `endUser` filter matches nothing
   * (e2b does not record an end user). Cost is estimated from the W0 table unless
   * `AGENTPROTO_E2B_PRICING` overrides it; unknown pricing yields
   * `costEur: null`, never `0`.
   */
  async usage(opts: { from: string; to: string; endUser?: string }): Promise<SandboxUsageWindow[]> {
    if (opts.endUser !== undefined) return []
    const fromMs = Date.parse(opts.from)
    const toMs = Date.parse(opts.to)
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return []
    const nowMs = Date.now()
    const pricing = resolveE2bPricing()
    const windows: SandboxUsageWindow[] = []
    for (const info of await listSandboxInfos()) {
      if (info.state === "paused") continue
      const startedMs = info.startedAt instanceof Date ? info.startedAt.getTime() : undefined
      const expiryMs =
        info.endAt instanceof Date ? info.endAt.getTime() : Number.POSITIVE_INFINITY
      const interval = clampInterval(startedMs, Math.min(expiryMs, nowMs), fromMs, toMs)
      if (interval === null) continue
      const activeSec = Math.floor((interval.toMs - interval.fromMs) / 1000)
      if (activeSec <= 0) continue
      const cpusKnown = Number.isFinite(info.cpuCount)
      const memoryKnown = Number.isFinite(info.memoryMB)
      const cpus = cpusKnown ? info.cpuCount : 0
      const memoryMiB = memoryKnown ? info.memoryMB : 0
      const vcpuSec = activeSec * cpus
      const gibSec = (activeSec * memoryMiB) / 1024
      windows.push({
        computer: info.sandboxId,
        tenantId: readMetadata(info, "tenantId") ?? "unknown",
        provider: "e2b",
        from: new Date(interval.fromMs).toISOString(),
        to: new Date(interval.toMs).toISOString(),
        activeSec,
        vcpuSec,
        gibSec,
        // Unknown sizing means unknown cost: never fabricate a concrete (or
        // zero) EUR figure from a missing CPU/RAM count.
        costEur: cpusKnown && memoryKnown ? e2bCostEur(vcpuSec, gibSec, pricing) : null,
      })
    }
    return windows
  },
}

/** Tail of `connect` — surface e2b's private-traffic token (when asked) and
 *  wrap the healthy handle. Split out so the `connect` body's try/catch stays
 *  a thin never-leak guard around the boot work. */
function finishConnect(
  sandbox: Sandbox,
  host: string,
  opts: SandboxBootOpts,
  spec: SandboxSpec,
  lifetimeMs: number,
  daemonToken: string | undefined,
): BootedSandbox {
  // `opts.expose === "private"` (only ever set by `attachSandbox`, see
  // @agentproto/runtime) surfaces e2b's own "restricted public traffic"
  // token, when the sandbox has one — it gates access to EVERY exposed
  // port, this one included, at e2b's edge (distinct from `SandboxOpts.
  // secure`, which only covers envd's own control-plane traffic — see
  // module docs). Best-effort: e2b's SDK only exposes the token as a
  // readonly property with no documented guarantee it's populated on a
  // reconnect for a sandbox that wasn't created with traffic restriction
  // enabled. Unverified against a live sandbox.
  return toBootedSandbox(sandbox, host, daemonToken, spec.extraPorts, lifetimeMs)
}

interface PreConnectObservation {
  /** Whether the box was paused right before connecting. Unknown reads as
   *  "no", so a failed connect only pauses a box it knows it woke up. */
  wasPaused: boolean
  /** Absolute deadline (`SandboxInfo.endAt`) read before connecting, when the
   *  read succeeded with a valid date. */
  endAtMs?: number
}

/** Best-effort control-plane read done BEFORE `Sandbox.connect`. A failed read
 *  is not a failed connect: it falls back to the current behavior (re-arm the
 *  configured lifetime unconditionally). */
async function observeBeforeConnect(sandboxId: string): Promise<PreConnectObservation> {
  try {
    const info = await Sandbox.getInfo(sandboxId, { apiKey: process.env.E2B_API_KEY })
    const endAtMs = info?.endAt instanceof Date ? info.endAt.getTime() : undefined
    return {
      wasPaused: info?.state === "paused",
      ...(endAtMs !== undefined && Number.isFinite(endAtMs) ? { endAtMs } : {}),
    }
  } catch {
    return { wasPaused: false }
  }
}

/** Decide whether `connect()` should call `sandbox.setTimeout` with the
 *  configured reconnect lifetime and what lifetime to report.
 *
 *  - paused box (or unknown/absent deadline): re-arm with the configured
 *    lifetime — the historical behavior.
 *  - running box whose observed deadline already extends at/after
 *    now + lifetime: leave it alone (a reconnect may prolong a deadline,
 *    never shorten one pushed further out elsewhere).
 *  - running box whose deadline is sooner: re-arm (this extends it).
 */
function resolveConnectArm(
  observation: PreConnectObservation,
  requestedLifetimeMs: number,
  nowMs: number,
): { armTimeout: boolean; lifetimeMs: number } {
  if (observation.wasPaused || observation.endAtMs === undefined) {
    return { armTimeout: true, lifetimeMs: requestedLifetimeMs }
  }
  const remainingMs = observation.endAtMs - nowMs
  if (remainingMs >= requestedLifetimeMs) {
    return { armTimeout: false, lifetimeMs: remainingMs }
  }
  return { armTimeout: true, lifetimeMs: requestedLifetimeMs }
}

/** The error of a `connect()` that failed after reaching the box. The box is
 *  kept: paused again when this connect woke it up, otherwise left running
 *  (another session may be using it) until its lifetime ends. */
async function failedConnectError(
  sandbox: Sandbox,
  sandboxId: string,
  wasPaused: boolean,
  lifetimeMs: number,
  err: unknown,
): Promise<Error> {
  if (err instanceof SandboxNotFoundError) return new SandboxBoxGoneError(sandboxId, err)
  const pausedAgain =
    wasPaused &&
    (await sandbox.pause({ keepMemory: true }).then(
      () => true,
      () => false,
    ))
  const state = pausedAgain
    ? "it was paused again, as it was before this connect"
    : `it may keep running for up to ${Math.ceil(lifetimeMs / 60_000)} min, then its own timeout action ` +
      "applies (pause, unless it was created with onTimeout: kill)"
  return new Error(
    `${err instanceof Error ? err.message : String(err)}\n` +
      `Sandbox "${sandboxId}" was not destroyed and still exists: ${state}.`,
    { cause: err },
  )
}

/** Poll `url` until it responds OK, or return false once `timeoutMs` elapses. */
async function probeHealth(
  url: string,
  timeoutMs: number,
  pollIntervalMs: number,
  headers: Record<string, string> = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const res = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(pollIntervalMs) })
      if (res.ok) return true
    } catch {
      // not up yet — fall through to the deadline check
    }
    if (Date.now() >= deadline) return false
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
  }
}

/** A background `commands.run` handle, narrowed to just what boot-readiness
 *  needs. Kept structural (not `import type { CommandHandle }`) so the health
 *  race stays trivially fakeable in unit tests and tolerant of a provider/SDK
 *  that returns a plainer object. */
interface BackgroundCommand {
  /** Resolves when the process finishes; REJECTS (`CommandExitError`) on a
   *  non-zero exit. Either way the process is gone. Absent ⇒ we can't observe
   *  an early exit and fall back to polling the deadline. */
  wait?: () => Promise<unknown>
  /** `undefined` while the process is still running. */
  exitCode?: number
  stdout?: string
  stderr?: string
}

/**
 * Poll `url` until the daemon is healthy, the deadline elapses, OR the daemon
 * process (`handle`) exits — whichever comes first. Returns `{ healthy,
 * exited }`. `exited: true` means the serve process died during boot, so the
 * caller can fail FAST (with the daemon's captured output) instead of waiting
 * out the full readiness window — the difference between a crashing image
 * surfacing its stderr in ~1s and hanging the HTTP/MCP call for 30s+.
 */
async function probeHealthOrExit(
  url: string,
  handle: BackgroundCommand,
  timeoutMs: number,
  pollIntervalMs: number,
  headers: Record<string, string> = {},
): Promise<{ healthy: boolean; exited: boolean }> {
  const deadline = Date.now() + timeoutMs
  let exited = false
  // `wait()` rejects with CommandExitError on a non-zero exit and resolves on
  // a zero exit — either way the daemon is no longer running, so treat both
  // identically. Only observe the exit when the handle actually supports it;
  // a plain `{}` (some tests/providers) must NOT be read as an instant exit.
  if (typeof handle.wait === "function") {
    void handle.wait().then(
      () => {
        exited = true
      },
      () => {
        exited = true
      },
    )
  }
  for (;;) {
    try {
      const res = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(pollIntervalMs) })
      if (res.ok) return { healthy: true, exited: false }
    } catch {
      // not up yet — fall through to the exit/deadline checks
    }
    if (exited || handle.exitCode !== undefined) return { healthy: false, exited: true }
    if (Date.now() >= deadline) return { healthy: false, exited: false }
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
  }
}

/** Best-effort tail of a background daemon handle's captured output, for
 *  embedding in a boot-failure error so a broken image is diagnosable from the
 *  caller's error alone. Empty when nothing was captured — a still-running but
 *  unhealthy daemon buffers its stdout until exit, so this is populated mainly
 *  when the process actually died. Bounded so a chatty crash can't bloat the
 *  error. */
function boxDaemonOutput(handle: BackgroundCommand): string {
  const joined = [handle.stderr ?? "", handle.stdout ?? ""]
    .map(s => s.trim())
    .filter(Boolean)
    .join("\n")
  const MAX = 2_000
  return joined.length > MAX ? `…${joined.slice(-MAX)}` : joined
}
