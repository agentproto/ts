/**
 * `~/.agentproto/config.json` — single hand-editable JSON for the
 * agentproto control plane's defaults. Sits alongside the existing
 * surface files (workspaces.json, credentials.json, sessions.json):
 *
 *   workspaces.json     which directories are workspaces + which is active
 *   credentials.json    tunnel host bearer tokens (mode 0600)
 *   sessions.json       last-known snapshot of the registry (informational)
 *   config.json         daemon defaults: port, bind, allowed origins,
 *                       tunnel host, feature toggles
 *
 * Resolution order for every daemon knob is:
 *   1. CLI flag (e.g. --port)
 *   2. Env var (where one exists, e.g. AGENTPROTO_TOKEN)
 *   3. config.json
 *   4. Hardcoded default
 *
 * This means a user can call `agentproto config set daemon.port 18791`
 * once and never re-pass `--port 18791` to `serve install` etc. CLI
 * flags still win for one-off overrides.
 *
 * Schema is intentionally narrow + extensible — unknown keys are
 * preserved on save (deep-merge), so a newer CLI writing a new
 * field won't drop one an older CLI doesn't know about. No secrets
 * here; credentials stay in credentials.json (mode 0600).
 */

import { agentprotoHome } from "./agentproto-home.js"
import { promises as fs } from "node:fs"
import { createHash } from "node:crypto"
import { dirname, join } from "node:path"
import type { SpawnDefaultsConfig } from "./spawn-defaults.js"
import { adapterDeprecation } from "./harness-alias.js"
import type { ModelRolesConfig } from "./model-roles.js"
import type { FollowTriageInput } from "./follow-triage.js"
import type { DeliveryApplyConfig } from "@agentproto/delivery"
import type { ReachRouteEntry } from "@agentproto/reach"
import type { SentinelRoute, SentinelRoutingMode } from "@agentproto/sentinel"
import { validateConfig } from "./config-schema.js"

export const CONFIG_VERSION = 1 as const

export interface DaemonConfig {
  /** Delivery supervision of push feeds (AIP-60 feeds): periodic check of the
   *  source's delivery history, bounded redelivery, ingress alerts. Off by
   *  default: it makes real GitHub calls (one listing per hook every 5 min,
   *  plus redeliveries). */
  deliverySupervision?: {
    enabled?: boolean
    /** Session that receives the ingress alerts. Absent: events and
     *  `daemon_health` only. */
    alertSessionId?: string
  }
  /** Absolute path to the workspace the daemon binds to at boot. */
  workspace?: string
  /** HTTP port. Default 18790. */
  port?: number
  /** Bind addr. Default 127.0.0.1. */
  bind?: string
  /** Trusted browser origins for mutating /sessions/* routes (in
   *  addition to the hardcoded localhost defaults). */
  allowedOrigins?: string[]
  /** Extra origins (or custom URI schemes) allowed to EMBED the standalone
   *  app page `GET /apps/:appId/ui` in an iframe, added to the built-in
   *  `vscode-webview:` / `vscode-file:`. For example a browser-based
   *  Telegram client. A different axis from `allowedOrigins` (who may call
   *  the daemon). Only exact `https://host[:port]` origins and custom
   *  schemes are honoured; `*`, wildcards and bare `http:`/`https:` are
   *  dropped with a warning at boot. A bare string is read as a
   *  comma-separated list. */
  frameAncestors?: string[] | string
  /** Dedicated sandbox origin for MCP App views (MCP Apps spec: view and
   *  host on different origins). `mode`: `subdomain` (default,
   *  `<token>.sandbox.localhost`), `port` (second listener on `port`, for
   *  browsers that do not resolve `*.localhost`) or `off` (opaque-origin
   *  srcdoc fallback). `publicOrigin`: one fixed public hostname (e.g. a
   *  tunnel hostname) that also serves views. */
  mcpAppSandbox?: {
    mode?: "subdomain" | "port" | "off"
    port?: number
    publicOrigin?: string
  }
  /** When true, the daemon does NOT auto-trust localhost-on-any-port.
   *  Only origins explicitly listed in `allowedOrigins` are allowed.
   *  Pair with a curated list (e.g. `["http://localhost:3000"]`) for
   *  hardened setups. Default false. */
  strictOrigins?: boolean
  /** Server label sent in tunnel hello frames. */
  label?: string
  /** Bearer token gating the gateway at boot (`AuthOptions` with
   *  `mode: "bearer"`). Unlike `remote_enable`'s ephemeral quick-tunnel
   *  token, this one lives in config.json and survives daemon restarts.
   *  Set via `agentproto config set daemon.authToken <token>` (e.g.
   *  `$(openssl rand -hex 32)`). Unset ⇒ the gateway boots with
   *  `mode: "none"` — fully open on loopback, same as today. */
  authToken?: string
  /** Opt-in eager resume-on-boot (session-survivability plan §5
   *  "Opt-in vs automatic", PR-4). When true, a daemon restart doesn't just
   *  leave agent-cli sessions dead-but-lazy-resumable — the boot pass eagerly
   *  re-spawns the eligible ones (those that died with
   *  `endedReason: "daemon-restart"` and still pass `canResume`) IN PLACE,
   *  restoring liveness without waiting for a prompt. Lazy resume-on-prompt is
   *  always on regardless of this flag (it costs nothing until someone acts);
   *  this flag only controls the *automatic* boot-time pass. Default false: a
   *  box-wide restart should not silently relaunch every adapter (cost, spawn
   *  storm, credential re-resolution), and default-off also keeps two daemons
   *  sharing the workspace buckets from racing to resume the same rows. Set via
   *  `agentproto config set daemon.resumeSessionsOnBoot true`. Surfaced in
   *  `daemon_health` / `GET /health`. */
  resumeSessionsOnBoot?: boolean
  /** Which sessions automatic boot recovery restores; all preserves legacy behavior. */
  bootResumePolicy?: "all" | "keepalive"
  /** Idle cutoff, in minutes, for eagerly resuming a `keepAlive` session at
   *  boot. A `keepAlive` row is exempt from the idle reaper, so without this
   *  it would be revived on every daemon restart even after its work finished
   *  days earlier. Rows idle longer than this (measured from their last
   *  turn-end) are left dead-but-lazy-resumable: the next prompt, or an
   *  explicit `session_restart`, revives them on demand. Explicitly pinned
   *  sessions are always resumed; an `operatorLabel` does not exempt a row
   *  (it is an identity stamped on every operator spawn). Default 30. Set to 0 to disable the
   *  cutoff (restore the old resume-everything behavior); only meaningful
   *  when `resumeSessionsOnBoot` is on. Set via
   *  `agentproto config set daemon.bootResumeKeepAliveMaxIdleMinutes 30`. */
  bootResumeKeepAliveMaxIdleMinutes?: number
  /** Boot re-ensure of installed apps' service owners. DEFAULT ON: an
   *  installed app's services are part of the service contract, and they
   *  are deterministic processes (cost/spawn-storm concerns behind
   *  `resumeSessionsOnBoot`'s default-off do not apply). Set
   *  `daemon.resumeServicesOnBoot false` to keep services down after a
   *  restart. Surfaced in `daemon_health` / `GET /health`. */
  resumeServicesOnBoot?: boolean
  /** Opt-in continue-on-boot (continue-interrupted). When true, right after
   *  the eager resume pass, the boot sends a "the daemon restarted mid-turn,
   *  check the state on disk and continue" prompt to every session the LAST
   *  restart interrupted mid-turn (`interrupted: true`) that is resumable,
   *  under the resume cap, idle, and whose resume didn't fail. Never loops: at
   *  most one auto-continue per restart and `MAX_AUTO_CONTINUE_ATTEMPTS` in a
   *  row without a successful turn-end. Default false — the interrupted prompt
   *  itself is never auto-retried, and a continue prompt is still a prompt
   *  (tokens, side effects), so it's opt-in. The manual
   *  `session_continue_interrupted` verb works regardless. Set via
   *  `agentproto config set daemon.continueInterruptedOnBoot true`. */
  continueInterruptedOnBoot?: boolean
  /** Idle agent-session reaper (PR-6). When set to a positive number of
   *  milliseconds, the daemon periodically retires agent-cli sessions that have
   *  been idle (not busy, not awaiting input, `status:"running"`) longer than
   *  this: it SIGTERMs the adapter child to free the process and flips the row
   *  to `killed`/`endedReason:"idle-reaped"` — dead-but-lazy-resumable (a later
   *  prompt revives it) and, critically, excluded from eager resume-on-boot
   *  (#638 gates on `endedReason === "daemon-restart"`), so enabling this makes
   *  eager resume safe: only genuinely-recent work survives a restart. Default
   *  OFF (unset / 0 / negative ⇒ the reaper never runs). Resolution order
   *  mirrors the module docblock: `AGENTPROTO_IDLE_REAP_AFTER_MS` env > this
   *  field > off. Set via `agentproto config set daemon.idleReapAfterMs
   *  <ms>`. Surfaced in `daemon_health` / `GET /health`. */
  idleReapAfterMs?: number
  /** Shorter idle threshold in ms for SANDBOXED sessions (a session running in
   *  a provider box — e2b, …). A finished turn never closes the session, so an
   *  idle box otherwise lives until its provider lifetime expires. A sandboxed
   *  session that is not busy, not blocked on a command/sub-agent/background
   *  task and not `keepAlive` is reaped once idle this long: a final checkpoint
   *  of its work, then the box is torn down per its lifecycle policy (kill
   *  unless the spec asked to pause), and a ledger row records the reap. The
   *  row stays revivable: a later prompt cold-boots a fresh box from the
   *  checkpoint branch. DEFAULT ON (15 min); `0` turns it off. Does not touch
   *  non-sandbox sessions (those follow `idleReapAfterMs` only). Resolution
   *  order: `AGENTPROTO_SANDBOX_IDLE_REAP_AFTER_MS` env > this field > 15 min.
   *  Set via `agentproto config set daemon.sandboxIdleReapAfterMs <ms>`. */
  sandboxIdleReapAfterMs?: number
  /** Crash-detect sweep interval in ms (crash-detect PR-1). Unlike
   *  `idleReapAfterMs`, this is DEFAULT ON (non-destructive observability):
   *  the daemon periodically probes every live agent-cli session's OS
   *  process (`process.kill(pid, 0)`) and, when it's provably gone with no
   *  exit event ever emitted for it, flips the row to
   *  `error`/`endedReason:"crashed"` with a `lastError` string — surfacing a
   *  death that would otherwise sit silently as `status:"running"` until the
   *  next prompt's RPC throws (or forever, for a parked session with no next
   *  prompt). Detects only; never restarts or notifies (later PRs). Set to a
   *  non-positive value to disable the sweep entirely. Resolution order
   *  mirrors `idleReapAfterMs`: `AGENTPROTO_CRASH_DETECT_INTERVAL_MS` env >
   *  this field > the hardcoded default (30s). Set via `agentproto config
   *  set daemon.crashDetectIntervalMs <ms>`. Surfaced in `daemon_health` /
   *  `GET /health`. */
  crashDetectIntervalMs?: number
  /** Restart-scheduler sweep interval in ms (restart-scheduler PR-2). OFF by
   *  default (unset / 0 / negative ⇒ the sweep never runs), unlike
   *  `crashDetectIntervalMs` — a positive value here only arms the periodic
   *  sweep that EXECUTES an already-scheduled restart; it never opts a
   *  session in by itself (that's the per-session `agent_start.restartPolicy`
   *  field). Resolution order mirrors `idleReapAfterMs`:
   *  `AGENTPROTO_RESTART_SWEEP_INTERVAL_MS` env > this field > off. Set via
   *  `agentproto config set daemon.restartSweepIntervalMs <ms>`. Surfaced in
   *  `daemon_health` / `GET /health`. */
  restartSweepIntervalMs?: number
  /** Default `restartPolicy` for BOX sessions (`agent_start.sandbox`) that
   *  were spawned with NO explicit `restartPolicy`. OFF unless set — an unset
   *  / false value changes nothing for anyone. When true, such a session is
   *  stamped with `on: ["sandbox-gone"]` (see
   *  `SANDBOX_GONE_DEFAULT_RESTART_POLICY` in `sessions.ts`), so a box session
   *  whose BOX dies — provider lifetime cap, reclaim, unrecoverable
   *  unreachability — is moved to a FRESH box by the restart scheduler
   *  instead of staying dead. An explicit per-session
   *  `agent_start.restartPolicy` always wins, and nothing else about
   *  restarts changes (classic `crashed`/`error` in-place revival still
   *  needs its own opt-in). Because the scheduler only SCHEDULES, turning
   *  this on with `daemon.restartSweepIntervalMs` unset also arms the sweep
   *  at 30s so the scheduled move actually executes. Set via `agentproto
   *  config set daemon.sandboxGoneRestartDefault true`. */
  sandboxGoneRestartDefault?: boolean
  /** Turn-liveness watchdog threshold in ms (turn-liveness-watchdog
   *  chantier). Same shape as `crashDetectIntervalMs`: DEFAULT ON
   *  (non-destructive observability). The daemon periodically sweeps every
   *  BUSY agent-cli session and, for one that is mid-turn, NOT legitimately
   *  `blockedOn` a subagent/command, and has had no adapter activity
   *  (`lastActivityAt`) for longer than this threshold, stamps
   *  `stalledSinceMs` on the descriptor and emits `session:stalled` —
   *  surfacing a dead adapter stream (network drop, hung child — zero
   *  frames mid-turn) that would otherwise sit indistinguishable from
   *  healthy long work: `status:"running"`, `lastError:null`, no other
   *  signal. Conservative by design: a session legitimately blocked on a
   *  long tool call is NEVER a candidate, no matter how long it's silent —
   *  see `stall-watchdog.ts`'s docblock for why. Detects only; never kills
   *  or restarts (this is a later concern, if ever). Set to a non-positive
   *  value to disable the sweep entirely. Resolution order mirrors
   *  `idleReapAfterMs`: `AGENTPROTO_TURN_STALL_AFTER_MS` env > this field >
   *  the hardcoded default (5 min). Set via `agentproto config set
   *  daemon.turnStallAfterMs <ms>`. Surfaced in `daemon_health` /
   *  `GET /health`. */
  turnStallAfterMs?: number
  /** How long an `external` session (a Claude Desktop / `claude` CLI session
   *  the daemon did not spawn, registered from `?callerSessionId=&host=` on
   *  `/mcp`) stays alive after its last MCP request / inbox poll. Default
   *  30 min; non-positive falls back to the default. Set via `agentproto
   *  config set daemon.externalSessionLivenessMs <ms>`. */
  externalSessionLivenessMs?: number
  /** Opt-in `claude-socket` wake adapter for external Claude Code sessions
   *  (`cc:<session_id>` rows). When true, a level 2+ message (next-turn /
   *  steer) also wakes the idle Claude Code process over its per-session
   *  unix socket, instead of waiting for the next hook poll. Level 1 (fyi)
   *  always falls back to the inbox. A `bypassPermissions` target is written
   *  to too, but Claude Code holds the message unless the user's
   *  `crossSessionInbound` is `accept`; the held message is also parked in the
   *  inbox (`agentproto doctor --fix`). Default false. Set via `agentproto config set daemon.claudeSocketWake true`. */
  claudeSocketWake?: boolean
  /** Local opt-in for private IPC wake notifications in these Codex Desktop chat UUIDs. */
  codexDesktopWakeThreadIds?: string[]
  /** Exact local chat UUIDs opted into bounded untrusted input on wake. */
  codexDesktopWakeDirectThreadIds?: string[]
  /** Senders trusted as instructions in a Codex Desktop direct wake: `off` (default) | `operator` | `tree` | explicit list (session ids, `label:<operatorLabel>`, `human`, `claude-desktop`). */
  desktopTrustedSenders?: "off" | "operator" | "tree" | string[]
  /** Per-thread override of `desktopTrustedSenders`, keyed by Codex Desktop chat UUID. */
  desktopTrustedSendersByThread?: Record<string, "off" | "operator" | "tree" | string[]>
  /** On-disk retention for REVIEW-LANE sessions (`origin: "review"` /
   *  `review:` label): a terminal review session whose last activity is older
   *  than this many days has its `~/.agentproto/sessions/<id>/` dir DELETED
   *  by the daemon's periodic retention sweep (boot + 10 min, then every 6 h)
   *  and `session_gc retention:true`. Default 7; `0` / negative disables the
   *  review rule. Set via `agentproto config set
   *  daemon.reviewSessionRetentionDays <days>`. */
  reviewSessionRetentionDays?: number
  /** On-disk retention for EVERY other terminal session, in days. Default
   *  OFF (unset / `0` / negative ⇒ regular sessions are never deleted).
   *  Pinned, keepAlive and live sessions (and ancestors of a live one) are
   *  never deleted either way. Set via `agentproto config set
   *  daemon.sessionRetentionDays <days>`. */
  sessionRetentionDays?: number
  /** Adapter-config cache retention, in days: once every session of a
   *  lineage is terminal and quiet this long, the periodic sweep deletes the
   *  cache paths of its `~/.agentproto/adapter-config/<id>/` dir (pnpm store,
   *  opencode snapshot/tool-output/log), keeping what a resume reads.
   *  Default 1; `0` / negative disables. Set via `agentproto config set
   *  daemon.harnessCacheRetentionDays <days>`. */
  harnessCacheRetentionDays?: number
  /** @deprecated Old name of `harnessCacheRetentionDays`, read only when
   *  that key is unset; removed in the next major of @agentproto/runtime. */
  adapterCacheRetentionDays?: number
}

export interface TitlerConfig {
  /** Enable the daemon-side session titler. Default false. */
  enabled?: boolean
  /** OpenRouter model id used to generate titles. Default
   *  `z-ai/glm-5.2@openrouter`. Requires `OPENROUTER_API_KEY` in the
   *  daemon's environment; without a key the titler falls back to the
   *  local (first-prompt-line) title. */
  model?: string
}

export interface JevConfig {
  /** Jev (TypeSafe System One) API key. Read by `resolveJevApiKey` BEFORE
   *  the `JEV_API_KEY` environment variable: the config file is the
   *  primary home for this first-party secret and the env var is the
   *  fallback. Secret: redacted by `config_get`. */
  apiKey?: string
  /** Jev model id. Default `jev-latest`. */
  model?: string
  /** Jev endpoint override. Default `https://api.typesafe.ai/v1/systemone`. */
  baseUrl?: string
}

export interface CatalogSourceConfig {
  /** HTTP(S) URL returning `{ entries: AppCatalogEntry[] }`. */
  url: string
}

export interface CatalogConfig {
  /** Remote app-catalog sources merged into `app_catalog`, IN ADDITION to the
   *  default catalog (`defaultSource`). When set, these win over (replace)
   *  `sources` in `~/.agentproto/app-catalog.json`. */
  sources?: CatalogSourceConfig[]
  /** The default public catalog (`DEFAULT_CATALOG_SOURCE_URL` in
   *  app-catalog.ts): `false` turns it off, a URL replaces it. Absent = on. */
  defaultSource?: string | false
}

export interface TunnelConfig {
  /** Cloud WS URL. When set + autoconnect=true, `agentproto serve`
   *  bootstraps with `--connect <host>`. */
  host?: string
  /** apt_ daemon token to present at the tunnel upgrade. When set,
   *  `agentproto serve` uses this BEFORE falling back to
   *  credentials.json — handy in profiles where the token-per-host
   *  mapping in credentials.json doesn't fit (e.g. host = tunnel URL
   *  but credentials were minted against the api URL). */
  token?: string
  /** Whether `agentproto daemon start` connects the tunnel by
   *  default. v0 only — implementer can ignore until daemon needs it. */
  autoconnect?: boolean
  /**
   * Opt into end-to-end encryption of the outbound `serve --connect` tunnel
   * (design: tunnel-e2e/v1). When true, the daemon negotiates a
   * token-authenticated ephemeral handshake with the host and wraps the tunnel
   * frames in an AEAD box, so even the trusted host loses plaintext visibility.
   * The handshake authenticates both ends against the shared `tunnel.token`, so
   * `token` MUST also be set. Fully backward-compatible: if the host doesn't
   * advertise e2e (an older host), the daemon falls back to today's plaintext
   * tunnel. Unset/false ⇒ plaintext, byte-identical to today. */
  e2e?: boolean
}

export interface FeaturesConfig {
  /** Hint that PTY is desired — informational; the daemon still
   *  detects node-pty's presence at runtime. */
  pty?: boolean
  /** Enable the local LLM Endpoint proxy sidecar (route registration,
   *  MCP tools, child-process lifecycle). Default false — the endpoint is
   *  an opt-in feature; when off, the `llm-endpoint` custom route is not
   *  registered and the `llm_endpoint_*` MCP tools are not exposed. */
  llmEndpoint?: boolean
  /** Expose this daemon's local inference endpoint(s) (the `llmEndpoint`
   *  sidecar above) to paired controllers over a HOST-scoped pairing —
   *  `GET /device-inference/v1/models` + `POST
   *  /device-inference/v1/chat/completions` in http-server.ts. Default
   *  false: even with `llmEndpoint` on, a plain remote-control pairing (or
   *  `serve --connect`) never gets these routes regardless of this flag —
   *  it also requires the pairing itself to be host-scoped (`pair offer
   *  --host` + `devices add`). Toggle via `agentproto devices
   *  share-inference on|off`. */
  deviceInferenceShare?: boolean
  /** Opt this daemon in to being usable as an `agent_start({ sandbox:
   *  "device:<name>" })` target (DEVICES-PLAN PR-D) — exposes
   *  `/device-spawn/*` in http-server.ts, a self-proxy onto this daemon's
   *  own `/mcp` + `/sessions/:id/events/stream`. Default false: even with
   *  this on, only a HOST-scoped pairing (`pair offer --host` + `devices
   *  add`) can reach the routes — a plain remote-control pairing never can,
   *  whatever this is set to. Toggle via `agentproto devices allow-spawn
   *  on|off`. */
  deviceSpawnAllow?: boolean
}

/**
 * Policy for `agentproto worktree new` (PLAN.md §1.4 — config carries
 * policy, never state; git itself is the authority for which worktrees
 * exist). This is the fix for the sprawl the plan measured: 31 linked
 * worktrees across 6 different parent directories, because there was no
 * `worktree new` verb and therefore no convention to converge on.
 */
/**
 * How the daemon isolates a freshly-spawned agent session into its own git
 * worktree (`agent_start.worktree`):
 *   - `"always"`      — every depth-0 spawn is provisioned into a worktree,
 *                       whether or not the caller asked. A cwd that is not in
 *                       a git repo has nothing to isolate, so it spawns plain.
 *   - `"on-request"`  — isolate ONLY when the caller passes `worktree`. This
 *                       is the default and the back-compatible behaviour:
 *                       today's callers pass nothing and spawn exactly where
 *                       they asked.
 *   - `"never"`       — isolation is off; an explicit `worktree` field is
 *                       REJECTED (loud, not silently ignored) so a caller
 *                       never believes it got an isolated tree it didn't.
 */
export type WorktreeIsolationMode = "always" | "on-request" | "never"

/**
 * What to do with a spawn that lands in the PRIMARY checkout of a git repo
 * (the clone a human works in, not a linked worktree) when the caller made no
 * explicit `worktree` request and did not pass `allowSharedCwd`
 * (`worktrees.sharedCheckout`):
 *   - `"allow"`   — spawn in place, say nothing (the pre-guard behaviour).
 *   - `"warn"`    — spawn in place and return a warning. The default.
 *   - `"isolate"` — at depth 0, provision a worktree for the spawn
 *                   automatically (daemon-minted, so reclaimed on exit when
 *                   clean). Nested spawns cannot provision; they get the warning.
 *   - `"reject"`  — refuse the spawn, loudly, pointing at `worktree: true` /
 *                   `allowSharedCwd: true`.
 */
export type SharedCheckoutPolicy = "allow" | "warn" | "isolate" | "reject"

export interface WorktreesConfig {
  /**
   * Absolute path new worktrees are created under. Layout:
   * `<root>/<repoName>/<slug>`. Resolution order (mirrors every other
   * knob in this file, see the module docblock): `--root` flag >
   * `AGENTPROTO_WORKTREES_ROOT` env > this field > the hardcoded default
   * `~/.agentproto/worktrees`. The default is a real single root, not
   * "unconfigured" — `worktree new` converges to one place with zero
   * setup, which is the only way the sprawl actually stops (the 6 roots
   * that exist today are 6 people each inventing a default by hand).
   */
  root?: string
  /**
   * Extra directories `agentproto maintain --all` scans for worktrees, in
   * addition to `root`. For pools that live outside `root` (a repo's own
   * `_worktrees/`, sibling `*-wt-*` dirs). Each dir holds worktrees directly
   * (`<dir>/<slug>`) or in buckets (`<dir>/<repo>/<slug>`); `~/` expands.
   * The `--worktrees-root` flag adds to this list, it does not replace it.
   */
  extraRoots?: string[]
  /**
   * Policy for `agent_start.worktree` isolation. Resolution order mirrors
   * the module docblock (there is no CLI flag — this is a daemon-side
   * policy read at spawn, not a per-invocation flag):
   * `AGENTPROTO_WORKTREES_ISOLATION` env > this field > the hardcoded
   * default `"on-request"`. `"on-request"` is deliberately the default:
   * any other would break back-compat by isolating callers that never
   * asked (see `worktree-isolation.ts`).
   */
  isolation?: WorktreeIsolationMode
  /**
   * Policy for a spawn that would start in the primary checkout of a git repo
   * with no `worktree` request and no `allowSharedCwd`. Resolution:
   * `AGENTPROTO_WORKTREES_SHARED_CHECKOUT` env > this field > `"warn"`.
   * See {@link SharedCheckoutPolicy}. Ignored when `worktrees.isolation` is
   * `"never"` or `"always"` (those already decide), and for sandbox spawns.
   */
  sharedCheckout?: SharedCheckoutPolicy
  /**
   * Max worktree provisionings running their HEAVY phases (`cloneGlobs`,
   * `depsCmd`, `copyGlobs`, the `worktree.setup` hooks) at once, daemon-wide.
   * A burst of `agent_start({worktree})` spawns otherwise runs that many
   * concurrent `pnpm install`s against one store on one disk (the 2026-09-28
   * incident: load average 170, installs 3.5x slower). The rest wait in a
   * FIFO queue, fair across spawning callers. `git worktree add` and the
   * cheap prep stay unthrottled. Resolution order:
   * `AGENTPROTO_WORKTREES_PROVISION_CONCURRENCY` env > this field > the
   * default `2`. An integer >= 1; `0` means unlimited (the pre-queue
   * behavior). Invalid values fall back to the default.
   */
  provisionConcurrency?: number
  /**
   * Per-repo overrides of {@link provisionConcurrency}, additional to (never
   * looser than) the global cap. Keys are an absolute repo-root path (`~/`
   * expands) or a bare repo directory name; values as above. Example:
   * `{ "demo-app": 1 }` serializes installs of that repo even when
   * other repos may install two at a time.
   */
  provisionConcurrencyByRepo?: Record<string, number>
  /**
   * Optional load guard: hold back starting a NEW heavy segment while the
   * 1-minute load average exceeds `cores x provisionLoadFactor`. Unset / `0`
   * = off (the default). Never blocks when nothing is running, so a loaded
   * host cannot deadlock the queue.
   */
  provisionLoadFactor?: number
  /**
   * Boot stall timeout for a provisioning, in ms: when the deps / setup-hook
   * process prints nothing for this long, its process tree is killed and the
   * session fails with `error` (phase, last output lines, elapsed). A slow
   * setup that keeps printing never trips it. `0` disables. Resolution order:
   * `agent_start.worktree.stallTimeoutMs` > env
   * `AGENTPROTO_WORKTREES_PROVISION_STALL_TIMEOUT_MS` > this field > the
   * default `120000`.
   */
  provisionStallTimeoutMs?: number
  /**
   * Hard cap on one provisioning's heavy segment, in ms (counted from when it
   * gets its slot, not while queued); same failure path as the stall timeout.
   * `0` disables. Resolution order: `agent_start.worktree.maxMs` > env
   * `AGENTPROTO_WORKTREES_PROVISION_MAX_MS` > this field > the default
   * `1800000` (30 min).
   */
  provisionMaxMs?: number
}

/**
 * Where `maintain_run` reports: the same shape as the `maintain` workflow's
 * `notify` input (`{ provider?, alias?, address?, source? }`, plus the
 * legacy `channel`). Passed to the workflow verbatim.
 */
export interface MaintainNotifyConfig {
  provider?: "telegram" | "agentpush"
  alias?: string
  address?: string
  source?: string
  channel?: string
}

/**
 * `maintain`: which repos the repo-maintenance runs cover, and the run
 * defaults, for `agentproto maintain --all` and the daemon's `maintain_run`
 * tool. Everything personal to one operator (which repos, the notification
 * target) lives here, in the uncommitted user config, so the shipped
 * routines stay generic.
 *
 * Repo list = (workspaces ? registered non-app workspaces that are a repo
 * toplevel : none) + (discover ? repos owning a worktree under
 * `worktrees.root` + `worktrees.extraRoots` : none) + `repos`, minus
 * `exclude`, deduped by
 * realpath of each repo's main toplevel. Explicit `--repo` / `repos` inputs
 * are added on top and are not filtered by `exclude`.
 */
export interface MaintainConfig {
  /** Include every workspace registered in `~/.agentproto/workspaces.json`
   *  (`agentproto workspace add`) that is not app-owned (`ownerApp`) and
   *  whose path is a git repo's toplevel. Default true. */
  workspaces?: boolean
  /** Discover repos owning a worktree under the worktrees roots. Default true. */
  discover?: boolean
  /** Extra repos (any dir inside one; `~/` expands), added to discovery. */
  repos?: string[]
  /** Repos left out (any dir inside one; `~/` expands). */
  exclude?: string[]
  /** Default `maxReviews` per run when the caller gives none. */
  maxReviews?: number
  /** Default reviewer model preset when the caller gives none. */
  reviewPreset?: string
  /** Default report target when the caller gives none. */
  notify?: MaintainNotifyConfig
  /** Most maintain runs (one per repo) executing at once; the rest wait
   *  `queued`. Default `DEFAULT_MAINTAIN_CONCURRENCY` (config-schema.ts). */
  concurrency?: number
  /** What a run does with `salvage` verdicts. */
  salvage?: {
    /** Open each pushed `pr-candidate` with no open PR as a draft PR. Default false. */
    openDraftPrs?: boolean
  }
}

/**
 * Policy for `agent_start.attach` — whether a spawn AUTO-attaches to its
 * calling session as parent lineage. `"always"` (the default) nests a
 * spawned child under the session that spawned it whenever that identity is
 * derivable (the trusted `?callerSessionId=` on the daemon self-ref URL, or
 * an explicit `parentSessionId` hint), so a supervisor's executors stop
 * landing as depth-0 orphans. `"on-request"` reverts to the pre-attach
 * behaviour: auto-attribution is off, and a child nests only when the caller
 * explicitly opts in (`attach: true` / `attach: { parent }` / an explicit
 * `parentSessionId`). Either way a per-call `attach: false` forces an
 * independent root, exactly as `worktree: false` opts out of isolation. See
 * `spawn-attach.ts`.
 */
export type SpawnAttachMode = "always" | "on-request"

/**
 * Policy for `agent_start`'s IMPLICIT dedupe — what happens when a caller
 * spawns with NO `idempotencyKey` at all (see `spawn-dedupe.ts`):
 *   - `"always"`      — the daemon DERIVES an implicit key from the spawn's
 *                       `label` (required — see below) plus a hash of the
 *                       initial `prompt`, and dedupes a same-adapter/cwd
 *                       repeat against it exactly as an explicit key would.
 *                       This is the default, mirroring `attach`'s own
 *                       "opt-in-only guard is not a guard" precedent above.
 *                       Deriving needs a `label` to produce anything at all
 *                       — an unlabelled spawn is untouched, which is what
 *                       keeps this safe for the fan-out pattern this repo
 *                       exercises (several agents into one cwd with no
 *                       shared label): see `spawn-dedupe.ts`'s docblock for
 *                       the full false-dedup analysis, and PR #803's own
 *                       no-opt-in label+cwd warning backstop in
 *                       `session-spawn.ts`, which independently landed on
 *                       the same label-is-the-signal boundary.
 *   - `"on-request"`  — no implicit derivation; only an explicit
 *                       `idempotencyKey` dedupes (today's behaviour,
 *                       unchanged). A per-call `dedupe: true` still opts in
 *                       under this policy, mirroring `attach: true`.
 * Either way a per-call `dedupe: false` disables implicit derivation for
 * that one spawn regardless of policy — the escape hatch, mirroring
 * `attach: false` / `worktree: false`. An explicit `idempotencyKey` always
 * wins over a derived one (derivation is only attempted when the caller
 * supplied none).
 */
export type SpawnDedupeMode = "always" | "on-request"

export interface SpawnConfig {
  /**
   * Attach policy for `agent_start`. Resolution order mirrors the module
   * docblock (no CLI flag — a daemon-side policy read at spawn):
   * `AGENTPROTO_SPAWN_ATTACH` env > this field > the hardcoded default
   * `"always"`. Unlike `worktrees.isolation` (whose default preserves
   * back-compat by NOT isolating), attach defaults ON: an orphaned executor
   * is a bug, not a feature, and the auto-parent is descriptor-only lineage
   * that never relaxes a privilege gate.
   */
  attach?: SpawnAttachMode
  /**
   * Implicit-dedupe policy for `agent_start`. Resolution order mirrors
   * `attach` above (no CLI flag — a daemon-side policy read at spawn):
   * `AGENTPROTO_SPAWN_DEDUPE` env > this field > the hardcoded default
   * `"always"`. See {@link SpawnDedupeMode} and `spawn-dedupe.ts` for the
   * full reasoning: a retry-safety guard that only works when a caller
   * remembers to ask for it (`idempotencyKey`) is not a guard — the same
   * argument `attach` already settled for parent lineage.
   */
  dedupe?: SpawnDedupeMode
}

/**
 * How the daemon starts a fresh session of an agent (by its operator label)
 * when something comes due or a wait is answered and none is alive.
 */
export type FollowupsLauncherConfig =
  | { type: "mcp_imported_call"; alias: string; toolName: string; args?: Record<string, unknown> }
  | { type: "command"; command: string; args?: string[]; timeoutMs?: number }


/**
 * Provenance policy — the opt-in `gh` PATH shim (`gh-provenance-shim.ts`).
 * Off by default. When `wrapGh` is on, every agent session the daemon spawns
 * gets a shim directory prepended to its PATH so that any `gh pr create` the
 * session (or an adapter subprocess shelling out — claude-code, codex, …) runs
 * has a deterministic `@agentproto-bot` provenance footer appended to the
 * created PR's BODY, matching the footer the cloud runner stamps. The TOOL
 * stamps, never the model; commit messages are never touched (the repo's
 * hygiene-check forbids attribution there). Resolution order mirrors
 * `spawn.attach`: `AGENTPROTO_PROVENANCE_WRAP_GH` env > this field > default
 * `false`.
 */
export interface ProvenanceConfig {
  /** Enable the opt-in `gh` provenance PATH shim for spawned sessions. */
  wrapGh?: boolean
}

/**
 * Approvals policy (`packages/runtime/src/approvals/`, E1a) — config for
 * the `web_click` human decision channel. See AIP-7
 * (https://agentproto.dev/docs/aip-7) for the full channel design.
 */
export interface ApprovalsConfig {
  /** Installed packages contributing approval decision surfaces. The daemon
   * owner installs these trusted packages beside config.json or the runtime. */
  decisionAdapters?: Array<{ package: string; secret: string }>

  /**
   * Origins allowed to decide a pending approval through `POST
   * /approvals/:id/decision` (in addition to the daemon's own per-boot
   * bearer token, which is ALWAYS required on that route regardless of
   * this list). Default empty — `web_click` is OFF until at least one
   * origin is configured. Lockout-shaped like `daemon.allowedOrigins`,
   * but a SEPARATE list: the general browser-origin allowlist is not
   * automatically trusted to decide approvals.
   */
  webOrigins?: string[]
  /**
   * Shared secret gating the `telegram` decide route (`POST
   * /approvals/:id/decision/telegram`) — presented by a trusted bot-bridge
   * service in place of `web_click`'s browser Origin (a Telegram webhook
   * callback has none). Default absent — the bridge bearer route is off.
   */
  telegramBotSecret?: string
  /**
   * Telegram tap-to-approve for the pending-permissions inbox
   * (`permission-telegram-bridge.ts`). The bridge starts only when BOTH
   * `permissionTelegramChatId` and a non-empty `permissionTelegramUserIds`
   * are set; default absent = no bridge, no behaviour change. Chat that gets
   * the approval messages and the only chat taps are accepted from.
   */
  permissionTelegramChatId?: string
  /** Telegram user ids allowed to tap Allow/Reject. */
  permissionTelegramUserIds?: string[]
  /** Bot credential alias (`telegram_bot_token_set`) and the signed telegram
   *  inbound endpoint alias that receives the taps. Default `"default"`. */
  permissionTelegramAlias?: string
  /** Tool names mirrored to Telegram. Default `["send_message"]`. */
  permissionTelegramTools?: string[]
  /**
   * Also send each pending approvals-engine record (`approval:requested`,
   * e.g. a Bureau recipe write) to the same Telegram chat as an
   * Approve / Refuse card (`approval-telegram-bridge.ts`). Reuses
   * `permissionTelegramChatId`, `permissionTelegramUserIds` and
   * `permissionTelegramAlias`; does nothing unless those are set. Default
   * false. Turning it on also adds `telegram` to new approvals' `channels`.
   */
  telegramApprovalCards?: boolean
  /**
   * Send the files named in `preview.attachments` to the Telegram chat as
   * documents and photos before the approval card. Default false: the card
   * only names them. Read at boot; lockout key (`writable: false`).
   */
  telegramAttachments?: boolean
  /**
   * Telegram user ids (digits only) allowed to read and decide ONE pending
   * approval through an approval link: a link-session token whose
   * `approvalId` claim equals the route's id, on `GET /approvals/:id` and
   * `POST /approvals/:id/decision/telegram` (`app-link-gate.ts`,
   * `approvals/http.ts`). Default empty = approval links are off. Lockout
   * key (`writable: false`): an agent must not widen who can approve.
   */
  humanTelegramIds?: string[]
  /**
   * Base URL of the authenticated human approval page (an external console).
   * The MCP `url` elicitation for a pending approval opens
   * `<uiBaseUrl>?approval=<id>`; it never carries a credential. Absent = no
   * approval elicitation is produced.
   */
  uiBaseUrl?: string
  /**
   * Lifetime of a pending approval that names no `expiresAt`, in ms from its
   * request; an explicit `expiresAt` always wins, and records already stored
   * without one get the same lifetime. 0 = none (pending until decided or
   * cancelled). Default 7 days (`DEFAULT_APPROVAL_TTL_MS`). Read at boot.
   */
  defaultTtlMs?: number
}

/**
 * REACH (`reach/`): how the daemon reaches its human. `routes.<principal>` is
 * the ordered list of adapter instances for that principal; only `owner` is
 * read today. Absent or empty: no router, the Telegram approval bridge
 * announces on its own exactly as before. Read at boot; lockout key, and each
 * webhook `secret` and chat-sdk `accessToken` is redacted on read.
 */
export interface ReachConfig {
  routes?: Record<string, ReachRouteEntry[]>
}

/**
 * Follow-up ledger policy (top-level `followups`).
 *
 * `represent`: present an unanswered approval to the human again, in active
 * hours only. Absent: no reminder is ever sent. Present: every field below is
 * optional and falls back to a generic example default, listed here as such
 * (no published evidence establishes an optimal cadence; tune it).
 *
 *   steps        delays after the previous presentation, one per reminder
 *                (ISO 8601). Default ["PT4H", "P1D", "P3D"].
 *   maxPerDay    reminders per human per local day; the first presentation
 *                is never counted nor held back. Default 3.
 *   quietHours   { start, end, timezone }: nothing is sent inside it, a
 *                reminder due then goes out when it ends. Default
 *                22:00 to 08:00 UTC.
 *   snoozes      [{ id, in, label }]: the "later" buttons. Default tomorrow,
 *                in 3 days, in a week.
 *   maxSnoozes   per wait, after which it joins the review. Default 3.
 *   dropLabel    the button that closes the wait and cancels the approval.
 *
 * When the steps are used up the wait is listed in the review and stays open:
 * the host never closes a wait on its own. Read at boot.
 */
export interface FollowupsConfig {
  /** Starts a fresh session of an agent when none carrying its operator label
   *  is alive. Absent: such a notice stays queued and is shown `undelivered`. */
  launcher?: FollowupsLauncherConfig
  /** A yes opens a commitment "act on it" for the owning agent, due after
   *  this many ms. 0 turns it off. Default 86400000 (24 h). */
  actOnYesMs?: number
  /** The test channel (`followups/test-channel.ts`): an agent opens a TEST
   *  card delivered to its own session and answers it itself (yes, later,
   *  drop it) to prove the follow-up mechanics without a human. Off by
   *  default; never reaches a phone or any REACH route. `actOnYesMs`: the
   *  act-on-yes delay of a test card (default 120000). `cardTtlMs`: how long a
   *  test card stays pending (default 3600000). */
  testChannel?: { enabled?: boolean; actOnYesMs?: number; cardTtlMs?: number }
  represent?: {
    steps?: string[]
    maxPerDay?: number
    quietHours?: { start: string; end: string; timezone: string } | null
    snoozes?: Array<{ id: string; in: string; label: string }>
    maxSnoozes?: number
    dropLabel?: string
  }
}

/**
 * MCP gateway policy (top-level `mcp`). Distinct from `defaults.mcp`, which
 * configures the MCP servers a SPAWN mounts.
 */
export interface McpConfig {
  /** How a tool call that reaches the gateway WITHOUT a caller identity
   *  (Claude Code / Claude Desktop talking to the MCP server directly, no
   *  `?session=` / bearer caller) is handled. `block` (default) refuses with
   *  `no_caller_identity`; `accept` allows an identity-less `message_send`
   *  to go out as the anonymous literal sender `claude-code` (never as any
   *  session, never an ACL elevation); `ask` parks the send on a human
   *  approval before delivering it. */
  noCallerIdentity?: "block" | "ask" | "accept"
  /**
   * Whether the root `/mcp` endpoint serves the stateless 2026-07-28 modern
   * era (`server/discover` and modern requests) alongside 2025-11-25.
   * Defaults to `true`. Set to `false` to route all `/mcp` traffic to the
   * legacy 2025-11-25 transport.
   */
  modernEra?: boolean
  /**
   * Whether the modern `/mcp` gateway projects held permissions and session
   * questions as MCP 2026-07-28 `input_required` elicitations (MRTR).
   * Defaults to `true`. Set to `false` to disable MRTR interception cleanly.
   */
  humanGate?: boolean
  /**
   * Beta MCP extensions served by the 2026-07-28 era of `/mcp`. Each defaults
   * to `true`; set one to `false` to stop announcing and serving it.
   */
  extensions?: {
    /** `io.modelcontextprotocol/skills`: `skills/list`, `skills/get`, `skill://` resources. */
    skills?: boolean
  }
  /**
   * Whether the `io.modelcontextprotocol/events` extension (`events/poll`) is
   * declared and served. Defaults to `true`. Set to `false` to fall back to
   * the three webhook methods (`events/list|subscribe|unsubscribe`) only.
   */
  eventsExtension?: boolean
  /**
   * Whether `events/stream` (push delivery over SSE, 2026-07-28 era only) is
   * served and `"push"` advertised in `events/list`. Defaults to `true`; only
   * read while `eventsExtension` is on.
   */
  eventsStream?: boolean
  /**
   * Whether pending approvals are projected as `url` elicitations (needs
   * `approvals.uiBaseUrl`). Defaults to `true`; only read when `humanGate` is on.
   */
  humanGateApprovals?: boolean
  /**
   * Whether a run parked on a human question is projected as a `form`
   * elicitation on the operator's next `workflow_status`. Defaults to `true`;
   * only read when `humanGate` is on.
   */
  humanGateRuns?: boolean
  /**
   * Whether the modern `/mcp` gateway offers the MCP Tasks extension: a
   * session turn started by `agent_start` / `agent_prompt` is answered with a
   * task handle for clients that declare the extension. Defaults to `true`.
   * Set to `false` to stop announcing it and answer those tools as before.
   */
  tasks?: boolean
  /** Which tools answer with a task: `both` (default), `agent_start` only, or `agent_prompt` only. */
  tasksTools?: "both" | "agent_start" | "agent_prompt"
  /** Retention of a task after it reaches a terminal state, in ms (default 24 h, clamped to `tasksMaxTtlMs`). */
  tasksTtlMs?: number
  /** Upper bound of the retention, in ms (default 7 days). */
  tasksMaxTtlMs?: number
  /** Cap on the non-terminal tasks one principal may hold at once (default 32). */
  tasksMaxPerPrincipal?: number
  /** Bound on the final text stored in a task result, in characters (default 8192). */
  tasksResultMaxChars?: number
}

/**
 * Sentinel auto-link policy (AIP-60 §6, step 4) — whether a PR an executor
 * session opens gets a sentinel created for it automatically.
 */
export interface SentinelConfig {
  /** Auto-watch a PR when a session opens one (`recordOpenedPr`, fed by
   *  `command_execute`'s stamper and the reconciler's tool-call and
   *  branch→PR lanes; PRs merely mentioned in a session's output are not
   *  auto-watched). Also arms a failed-run watch (outside PRs) for a session
   *  that dispatches a workflow. When unset it defaults to `true`, whatever
   *  the `gh` auth state — only an explicit `false` turns it off. Per-spawn
   *  opt-out: `agent_start.sentinel: false`. */
  autoWatchPrs?: boolean
  /** Urgency the auto-created PR sentinel delivers at (`fyi` | `next-turn` |
   *  `steer` | `interrupt`). Default `"next-turn"`. Read per PR, so a
   *  `config_set` applies to the next one without a restart. */
  autoWatchUrgency?: "fyi" | "next-turn" | "steer" | "interrupt"
  /** Signal-routing rule table (`@agentproto/sentinel`'s `sentinel-routes.ts`):
   *  which provider should carry which subject. Shadow only for now: the
   *  router decides, logs to `~/.agentproto/sentinel-routing.jsonl` and
   *  stamps `route` on the sentinel, it never changes the provider used. */
  routes?: SentinelRoute[]
  routing?: {
    /** `shadow` (default). `enforce` is accepted but not applied yet. */
    mode?: SentinelRoutingMode
  }
}

/**
 * Delivery-kernel application policy (`@agentproto/delivery`). Which event
 * types a producer hands to the kernel's level mapping; everything not opted
 * in keeps its original delivery path.
 */
export interface DeliveryConfig {
  apply?: DeliveryApplyConfig
}

/**
 * Session-follow policy (`session-follow.ts` + `follow-triage.ts`).
 */
export interface FollowConfig {
  /** Daemon-wide triage default for every session-follow digest: classify
   *  each event `wake`/`fyi`/`drop` BEFORE a digest is allowed to wake the
   *  follower. OFF by default. A follow's own `triage` block overrides it. */
  triage?: FollowTriageInput
}

/**
 * Review-primitive host policy (`@agentproto/review` + `review-runner.ts`).
 */
export interface ReviewConfig {
  /** The owner identity attestation signatures claim (`attestor.signature.
   *  principal`) — see `review-signing.ts`'s `resolvePrincipal`. When unset,
   *  the daemon falls back to `git config user.email` of the reviewed repo,
   *  then a host-derived value; this never blocks signing, it only lets an
   *  operator pin one identity across every repo the daemon reviews. */
  principal?: string
  /** Extra attempts for an agent lane whose reviewer turn ends in a
   *  transient error (dropped socket, 5xx, overloaded provider). Auth,
   *  quota and unknown-model errors are never retried. Default 1; `0`
   *  disables; capped at 5. All attempts share the lane's `timeoutMs`. */
  laneRetries?: number
  /** Reviewer presets (harness/user preset ids — the same surface lanes use,
   *  so the OpenRouter-billing guard and wallet cooldowns apply) the bounded
   *  verdict-RECOVERY step may run on, tried in order. That step runs only
   *  when a reviewer ends its turn without a valid verdict file: a small,
   *  read-only, tool-less model reads the reviewer's own latest output and
   *  either recovers its stated conclusion or classifies why it failed.
   *  Prefer a small subscription/free route. Unset or empty ⇒ no recovery
   *  model: such a lane is left incomplete (`recovery.outcome:
   *  "unavailable"`). The `review.recovery` model role (`models` block)
   *  overrides the model/profile these presets would run. */
  recoveryPresets?: string[]
}

/**
 * Session-presence policy — how the dashboard triages a session into its
 * `running` / `tending` / `attention` / `quiet` presence state (see
 * `session-presence.ts`). Optional block on `AgentprotoConfig.sessions`.
 */
export interface SessionsConfig {
  /**
   * How long (seconds) a session stays shown as `running` after its last
   * turn ends, before it settles into `attention`/`quiet`. The grace window
   * is measured from the session's most recent `lastActivityAt` — ANY new
   * event resets it — so a session that just answered does not read as
   * "quiet" the instant its turn finishes, but something that went idle long
   * ago, with nothing waiting on it, settles grey. Resolution order mirrors
   * every other knob in this file (module docblock): env var
   * `AGENTPROTO_SESSIONS_ATTENTION_DELAY_SEC` > this field > the hardcoded
   * default `60`. Absent ⇒ 60s.
   */
  attentionDelaySec?: number
  /**
   * Root directory the daemon stores per-session transcripts under — each
   * session's `events.jsonl` lands at `<eventsDir>/<sessionId>/events.jsonl`
   * (and a terminal session's `terminal.jsonl` alongside it). Every
   * reader/writer (transcript writer, `/sessions/:id/events` HTTP routes,
   * exports, tool-call/usage logs) resolves through this single knob.
   * Resolution order mirrors every other knob in this file: relative paths
   * resolve against the home directory. Absent ⇒ the hardcoded default
   * `~/.agentproto/sessions` — zero behaviour change out of the box. A
   * change requires a daemon restart to take effect (and existing sessions'
   * transcripts do NOT move).
   */
  eventsDir?: string
  /**
   * Who answers the terminal queries a PTY child sends at startup (device
   * attributes, XTVERSION, cell size, graphics probe, ...). `auto`: the most
   * recently attached terminal answers; with none attached, the daemon
   * answers a minimal set itself. `off`: queries reach the clients untouched
   * and nobody answers when none is attached. Env var
   * `AGENTPROTO_PTY_QUERIES` > this field > `auto`. Applies to PTYs spawned
   * after a daemon restart.
   */
  terminalQueries?: "auto" | "off"
  /**
   * Whether the daemon, answering for a PTY with no attached terminal,
   * reports graphics support ("OK" to the graphics probe). Only turn it on
   * when the terminals that attach really display that image protocol. Env
   * var `AGENTPROTO_PTY_GRAPHICS` > this field > `false`.
   */
  terminalGraphics?: boolean
  /**
   * Cell size in pixels, `<width>x<height>`, that the daemon reports
   * (`CSI 14 t`, `CSI 16 t`) and writes in the PTY window size. Env var
   * `AGENTPROTO_PTY_CELL_SIZE` > this field > `10x20`. An approximation:
   * the daemon does not know the real cell size of the clients. It only
   * matters when the daemon answers (no terminal attached); an attached
   * terminal answers these queries with its own size. The window pixel
   * size is `cols x width` by `rows x height` of this value, whatever the
   * clients really display.
   */
  terminalCellSize?: string
  /**
   * Name the daemon gives for XTVERSION when it answers for a PTY with no
   * attached terminal. Some programs enable a feature only for terminals
   * they know by name (Claude Code draws images only for kitty, Ghostty or
   * iTerm2, on top of `terminalGraphics`). Env var
   * `AGENTPROTO_PTY_TERMINAL_NAME` > this field > `agentproto`.
   */
  terminalName?: string
}

/**
 * Where the daemon's AIP-72 memory store lives (`memory-stores.ts`). The
 * `memory_*` MCP tools and the spawn digest read the store at this root
 * unless an agent's AIP-42 `memory.store` names its own files root.
 */
export interface MemoryStoreConfig {
  /**
   * Root of the default reference-layout store (`items/<type>/<id>.md`,
   * `proposals/<id>.md`). Absolute, `~/`, or relative to the home
   * directory. Read at boot; unset means `~/.agentproto/memory`.
   */
  root?: string
  /**
   * What the harness's own auto memory does in a session that binds no
   * AIP-72 memory (so nothing is projected into, or captured back from, its
   * native dir). `"keep"` (default): the harness keeps writing its private
   * notes, which die with the session's config dir. `"off"`: the harness's
   * auto memory is switched off for those sessions, so a lesson goes through
   * the shared `memory_write` tool instead of a file nobody reads again.
   * Only claude-code has an auto memory to switch off today. Read at spawn.
   */
  harnessAutoMemory?: "keep" | "off"
}

/**
 * Policy for the daemon's own AGENTS.md resolution + injection (WP-R2) —
 * how a spawned session's initial prompt carries the repo's `AGENTS.md`
 * (see `agents-md.ts`). The daemon resolves the nearest `AGENTS.md` walking
 * up from the session's `cwd`, bounded by that repo's git toplevel, and
 * injects one AGENTS.md block after the role disposition whenever the spawn
 * carries a prompt.
 */
export interface AgentsMdConfig {
  /**
   * Inline-vs-pointer threshold in KiB. A resolved AGENTS.md whose byte size
   * is STRICTLY LESS than `inlineMaxKb` KiB is inlined in full into the
   * spawn's initial prompt, clearly delimited; `>=` the threshold is injected
   * as a short pointer telling the agent to read the file before its first
   * tool call instead. An absent AGENTS.md (nothing found up the walk) injects
   * nothing but is still reported on the descriptor via
   * `SessionDescriptor.agentsMdMode === "absent"`. Resolution order mirrors
   * the module docblock (no CLI flag, and no env override — not part of the
   * approved design): this field > the hardcoded default `8` (KiB).
   */
  inlineMaxKb?: number
}

export interface PairingConfig {
  /** Rendezvous broker WS URL (ws:// or wss://) used by `pair offer` and by
   *  autoconnect on boot. When unset, `pair offer` requires an explicit
   *  `--rendezvous`. Mirrors `tunnel.host`. */
  rendezvous?: string
  /** Whether the daemon opens standing rendezvous connections for every
   *  persisted pairing on boot (so a paired client can reconnect anytime).
   *  Mirrors `tunnel.autoconnect`. Default true when a rendezvous is set. */
  autoconnect?: boolean
  /** Web pair page for `pair offer --qr` (the offer rides in its fragment).
   *  A template with `{fp}` in the HOSTNAME, filled with the daemon
   *  fingerprint (one origin per daemon), or a plain http(s) URL (one shared
   *  origin). Unset → `https://{fp}.agentproto.cloud/pair`. `--pair-page`
   *  overrides it. */
  pairPage?: string
}

/**
 * A user-defined generic ACP agent — the config-file half of
 * `AcpAgentSpec` (the slug is the record key in `acpAgents`, so it's
 * omitted here). Any CLI that already speaks the Agent Client Protocol
 * can be wired with zero code by declaring one of these under
 * `acpAgents.<slug>` in `~/.agentproto/config.json`; the CLI's
 * `acpHandleFromSpec` mints a runnable `AgentCliHandle` from it at
 * resolve time (see `packages/cli/src/registry/acp-generic.ts`). Kept
 * in this package (not the CLI's) so `config.ts` stays the single
 * source of truth for the config surface without a cli→runtime→cli
 * import cycle — the CLI's `AcpAgentSpec` extends this shape.
 */
export interface AcpAgentConfigEntry {
  /** Display name. Defaults to the slug when omitted. */
  name?: string
  /** One-line description surfaced in `agentproto acp ls`. */
  description?: string
  /** Executable to spawn, e.g. "gemini". */
  bin: string
  /** Extra argv appended after `bin`, e.g. ["--experimental-acp"]. */
  bin_args?: string[]
  /** Extra environment variables for the spawned process. */
  env?: Record<string, string>
  /** Flag the CLI uses to receive the working directory, if it needs
   *  one passed explicitly (most ACP agents take cwd over the wire). */
  cwd_flag?: string
  /** When true, advertise resumable + native-resume continuation. */
  resumable?: boolean
  /** Known model ids for the agent (informational + validation hints). */
  models?: { default?: string; allowed?: string[] }
  /** Billing endpoint this CLI's own auth bills (e.g. "mistral",
   *  "moonshot", "google") — the provider whose wallet/auth-profile the
   *  agent consumes. Lets clients link the harness to that provider's
   *  wallets even when no model list is declared. Unset when the CLI's
   *  billing target isn't a single known endpoint. */
  provider?: string
  /** Shown when `bin` is missing from PATH (how to install the CLI). */
  install_hint?: string
  /** Declare `capabilities.deferredToolDiscovery`: the CLI can call an MCP tool
   *  that the daemon hid from `tools/list` after finding it via `tool_search`.
   *  Only set it after proving that live: it makes the daemon's self-mount
   *  deferred by default for this harness (a small-context CLI otherwise loads
   *  every daemon tool schema up front and starts near its context limit). */
  deferred_tool_discovery?: boolean
  /** Slash-command names (no leading `/`) a session of this agent may run on
   *  itself via `session_command_self`. Absent/empty ⇒ none. */
  self_commands?: string[]
}

/**
 * Per-environment connection bundle. A profile overrides specific
 * fields of the top-level `daemon` / `tunnel` / `features` blocks
 * when selected via `--profile <name>` (or the top-level
 * `activeProfile` setting). Missing fields fall through to the
 * top-level config, so a profile only needs to declare what's
 * different — typically just `tunnel.host` + `tunnel.token`.
 *
 * Example:
 *   {
 *     "daemon": { "workspace": "/code", "port": 18790 },
 *     "activeProfile": "local",
 *     "profiles": {
 *       "local": { "tunnel": { "host": "ws://localhost:3200/connect",
 *                              "token": "apt_local", "autoconnect": true } },
 *       "prod":  { "tunnel": { "host": "wss://tunnel.example.com/connect",
 *                              "token": "apt_prod",  "autoconnect": true },
 *                  "daemon": { "port": 18791 } }
 *     }
 *   }
 *
 * Sandbox daemons generate per-sandbox profile entries at provision
 * time so the daemon inside the sandbox boots with
 * `agentproto serve --profile sandbox-<id>` and no extra plumbing.
 */
export interface ProfileConfig {
  daemon?: DaemonConfig
  tunnel?: TunnelConfig
  features?: FeaturesConfig
}

/**
 * A user-defined named terminal/TUI preset stored in
 * `~/.agentproto/config.json` under `terminalPresets`. Presets keep
 * local launch recipes (argv, env, cwd, name/label) out of shared
 * adapter manifests — e.g. pointing a Claude Code TUI at a local
 * LLM gateway without retyping proxy env vars every spawn.
 */
export interface TerminalPreset {
  /** Command + args to spawn. When provided, `sessions terminal` can
   *  be used without `-- <argv...>`. */
  argv?: string[]
  /** Extra environment variables layered on top of the daemon's
   *  inherited process.env. Values MUST be strings. */
  env?: Record<string, string>
  /** Working directory for the PTY session. Relative paths are
   *  resolved against the current working directory at CLI time. */
  cwd?: string
  /** Workspace slug used for cwd fallback when `cwd` is omitted. */
  workspace?: string
  /** Stable session name passed to the registry (`name` field). */
  name?: string
  /** Human-readable label surfaced in session listings. */
  label?: string
  /** Named auth profile (e.g. `claude-team`, an OpenCode Go profile)
   *  the provider TUI bills instead of the daemon's ambient login. Resolved
   *  by the daemon at spawn (`resolveTerminalAccess`); an unresolvable
   *  profile refuses the spawn rather than falling back. */
  accessProfile?: string
}

export interface AppsConfig {
  /** appId -> absolute paths outside the app folder the app may READ
   *  (never write). Validated by `app-read-grants.ts`; hand-edit only. */
  readGrants?: Record<string, string[]>
  /** Global root for installed apps' durable data. Each app's dir is
   *  `<dataRoot>/<encoded appId>`. Fallback chain when unset:
   *  `AGENTPROTO_APP_DATA_ROOT`, else `<daemon dir>/app-data`. Hand-edit
   *  only, applied on restart; `config_set` never writes it. */
  dataRoot?: string
  /** Root for installed apps' state ledgers (`<stateRoot>/<encoded appId>`).
   *  Default `<daemon dir>/app-state`. Hand-edit only, applied on restart;
   *  `config_set` never writes it. */
  stateRoot?: string
  /** appId -> data dir override for one installed app. Beats the app's
   *  recorded data dir at install time; never moves existing data by
   *  itself. Hand-edit only, applied on restart; `config_set` never
   *  writes it. */
  dataDirs?: Record<string, string>
  /** AIP-53 backup hook. An operator-provided shell command the daemon runs
   *  on a cadence with the data roots in its environment; `frequency` and
   *  `maxAge` accept a duration (`"30m"`, `"6h"`, `"1d"`) or milliseconds.
   *  The daemon records the last success and reports `appBackup.stale`; it
   *  never picks the tool or the destination. Hand-edit only, applied on
   *  restart; `config_set` never writes it. */
  backup?: {
    command: string
    frequency: string | number
    maxAge: string | number
  }
  [unknown: string]: unknown
}

/** The daemon's public push entry (webhooks are pointed at it). */
export interface IngressConfig {
  /** Public origin that reaches this daemon alone, e.g. `https://hooks.example.com`.
   *  Designates the address; `AGENTPROTO_PUBLIC_URL` still wins. Without it (and
   *  without a tunnel with role `ingress`) several candidate tunnels make push
   *  readiness "not ready" instead of guessing. */
  publicUrl?: string
  [unknown: string]: unknown
}

export interface AgentprotoConfig {
  version?: number
  ingress?: IngressConfig
  daemon?: DaemonConfig
  tunnel?: TunnelConfig
  features?: FeaturesConfig
  /** E2E daemon-pairing defaults (rendezvous URL + autoconnect). */
  pairing?: PairingConfig
  /** Where `agentproto worktree new` creates worktrees. See
   *  {@link WorktreesConfig}. */
  worktrees?: WorktreesConfig
  /** Repo-maintenance repo set + run defaults (`maintain --all`,
   *  `maintain_run`). See {@link MaintainConfig}. */
  maintain?: MaintainConfig
  /** Spawn-time policy (`agent_start`). See {@link SpawnConfig}. */
  spawn?: SpawnConfig
  /** Session-presence policy for the dashboard. See {@link SessionsConfig}. */
  sessions?: SessionsConfig
  /** Provenance policy — the opt-in `gh` PATH shim. See {@link ProvenanceConfig}. */
  provenance?: ProvenanceConfig
  /** Approvals policy — the `web_click` origin allowlist. See {@link ApprovalsConfig}. */
  approvals?: ApprovalsConfig
  /** How the daemon reaches its human. See {@link ReachConfig}. */
  reach?: ReachConfig
  /** Follow-up ledger policy: how an unanswered approval is presented again.
   *  See {@link FollowupsConfig}. */
  followups?: FollowupsConfig
  /** MCP gateway policy. See {@link McpConfig}. */
  mcp?: McpConfig
  /** Sentinel auto-link policy. See {@link SentinelConfig}. */
  sentinel?: SentinelConfig
  /** Session-follow policy (triage). See {@link FollowConfig}. */
  follow?: FollowConfig
  /** Delivery-kernel application policy. See {@link DeliveryConfig}. */
  delivery?: DeliveryConfig
  /** Review-primitive host policy. See {@link ReviewConfig}. */
  review?: ReviewConfig
  /** Daemon-side AGENTS.md resolution/injection policy. See {@link AgentsMdConfig}. */
  agentsMd?: AgentsMdConfig
  /** The default AIP-72 memory store. See {@link MemoryStoreConfig}. */
  memory?: MemoryStoreConfig
  /** Model roles: ROLE → model id (or `{ model, route?, profile? }`), the
   *  one place reviewer/judge models are configured. Layer 3 of the
   *  precedence documented in `model-roles.ts` (input > workspace
   *  `agentproto.json` > this > built-in default). Role names contain dots,
   *  so `getConfigKey`/`setConfigKey` treat everything after `models.` as
   *  ONE key (`models.review.pr` → `models["review.pr"]`). */
  models?: ModelRolesConfig
  /** Active model role preset (`MODEL_ROLE_PRESETS` in `model-roles.ts`):
   *  one key to switch the review roles between named model sets. Layer 4
   *  of the role precedence — an explicit `models.<role>` still wins. */
  modelRolePreset?: string
  /** Daemon-side session titler (`session-titler.ts`). DEFAULT OFF — when
   *  `enabled` is not explicitly true the titler is a complete no-op and
   *  nothing renames anything. When on, at the end of the FIRST completed
   *  turn of a `kind:"agent-cli"` session whose label is still a spawn
   *  default (`chat-starter`, `chat-starter-autoprompt`, `agentproto`, empty,
   *  or equal to the derived title), the daemon generates a short prosaic
   *  title (4-8 words) from the first turn's transcript and renames the
   *  session via the same write path as `session_rename`. Generation tries
   *  OpenRouter (`model`, default `z-ai/glm-5.2@openrouter`, needs
   *  `OPENROUTER_API_KEY`) and falls back locally (first line of the first
   *  user prompt, 6 whole words) on any failure. A user-created label is
   *  NEVER overwritten, and a session is titled at most once. */
  titler?: TitlerConfig
  /** Jev judge backend settings (`jev-client.ts`). See {@link JevConfig}. */
  jev?: JevConfig
  /** App catalog settings (`app-catalog.ts`). See {@link CatalogConfig}. */
  catalog?: CatalogConfig
  /** Named connection profiles. See `ProfileConfig` for the merge
   *  semantics — a profile's fields shallow-override the top-level
   *  defaults for the selected run. */
  profiles?: Record<string, ProfileConfig>
  /** Profile name to use when `--profile` isn't passed. When unset,
   *  the top-level `daemon` / `tunnel` blocks are used directly. */
  activeProfile?: string
  /** Account slots (AIP-46 access axis): slot name (no dot) -> real auth
   *  profile id. A `profileRef` of `slot:<name>` resolves through this map at
   *  the moment of use (`resolveProfileRef`, `account-slots.ts`). A value is
   *  one profile id, or an ordered list of profile ids: the slot then resolves
   *  to the first account that is enabled, may run the model and is not
   *  `exhausted` in `account-health.json`. */
  accountSlots?: Record<string, string | string[]>
  /** Default `skills` + `options` auto-applied to every `agent_start`
   *  spawn — global and per-adapter. See `resolveSpawnDefaults` in
   *  `spawn-defaults.ts` for the merge precedence with an explicit call.
   *  Absent ⇒ current behaviour exactly (no regression). */
  defaults?: SpawnDefaultsConfig
  /** User-defined generic ACP agents, keyed by adapter slug. Each entry
   *  is minted into a runnable handle by the CLI's `acpHandleFromSpec`
   *  when `resolveAdapter(slug)` finds no npm adapter package. User
   *  entries shadow the curated `ACP_CATALOG` on slug collision. */
  acpAgents?: Record<string, AcpAgentConfigEntry>
  /** User-defined named terminal/TUI presets. Local-only; never
   *  packaged in shared adapter manifests or defaults. */
  terminalPresets?: Record<string, TerminalPreset>
  /** Operator-side settings for installed apps. Never read from an app
   *  manifest: an app cannot grant itself anything here. */
  apps?: AppsConfig
  /** Unknown keys preserved across save round-trips. */
  [unknown: string]: unknown
}

export const CONFIG_FILE_PATH = (): string =>
  join(agentprotoHome(), "config.json")

/**
 * Drop any `acpAgents` entries that aren't a shape we can turn into a
 * handle. The one hard requirement is a non-empty string `bin` (the
 * executable to spawn); everything else is optional and defaulted
 * downstream. Invalid entries are removed rather than throwing so the
 * daemon still boots — one warning names the offending slug so the
 * user can fix their config. Returns `undefined` when nothing valid
 * remains, keeping the key absent (== "no generic agents").
 */
function sanitizeAcpAgents(
  raw: unknown,
  target: string,
): Record<string, AcpAgentConfigEntry> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    console.warn(
      `[runtime/config] ${target}: 'acpAgents' is not an object — ignoring`,
    )
    return undefined
  }
  const out: Record<string, AcpAgentConfigEntry> = {}
  for (const [slug, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof (value as { bin?: unknown }).bin === "string" &&
      (value as { bin: string }).bin.length > 0
    ) {
      out[slug] = value as AcpAgentConfigEntry
    } else {
      console.warn(
        `[runtime/config] ${target}: acpAgents.${slug} is missing a string 'bin' — ignoring`,
      )
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Tracks, per config file path, the content hash of the last invalid read we
 * already warned about — `loadConfig` is called on every spawn and by
 * several per-call resolvers (`worktree-isolation.ts`, `spawn-attach.ts`,
 * `spawn-dedupe.ts`, `session-presence.ts`, …), so without this a single bad
 * hand-edit would re-warn on every single call. Warn once per (path,
 * content) pair: the same invalid content warns exactly once per process;
 * editing the file (even back to a previously-seen invalid state) warns
 * again, since the hash is the only memory kept, not a boolean per path.
 */
const warnedInvalidConfigHashes = new Map<string, string>()
/** Same once-per-(path, content) memory, for the deprecated harness keys. */
const warnedDeprecatedConfigHashes = new Map<string, string>()

/**
 * The deprecated `adapter` spellings a config still uses, one dated line
 * each. Read-only: the daemon never rewrites the file to migrate them; the
 * old keys keep working as a fallback of the new ones.
 */
export function harnessConfigDeprecations(cfg: AgentprotoConfig): string[] {
  const out: string[] = []
  if (cfg.defaults?.adapters !== undefined) {
    out.push(adapterDeprecation("defaults.adapters", "defaults.harnesses") +
      " (a field set under defaults.harnesses.<slug> wins)")
  }
  if (cfg.daemon?.adapterCacheRetentionDays !== undefined) {
    out.push(adapterDeprecation("daemon.adapterCacheRetentionDays", "daemon.harnessCacheRetentionDays"))
  }
  return out
}

/** `daemon.harnessCacheRetentionDays`, falling back to the deprecated
 *  `daemon.adapterCacheRetentionDays`. */
export function harnessCacheRetentionDays(cfg: AgentprotoConfig): number | undefined {
  const value = cfg.daemon?.harnessCacheRetentionDays ?? cfg.daemon?.adapterCacheRetentionDays
  return typeof value === "number" ? value : undefined
}

function hashConfigContent(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex")
}

/**
 * Load config.json. Returns an empty object (NOT null) when the file
 * is missing, malformed, or unreadable — callers can `cfg.daemon?.port`
 * safely without null-guards. Errors during a malformed-read are
 * logged once so the user notices the file is broken without the
 * daemon refusing to boot.
 */
export async function loadConfig(path?: string): Promise<AgentprotoConfig> {
  const target = path ?? CONFIG_FILE_PATH()
  try {
    const raw = await fs.readFile(target, "utf8")
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const cfg = parsed as AgentprotoConfig
      // Sanitize `acpAgents` in the same tolerant spirit as the rest of
      // this loader: a malformed entry is dropped (with one warning) so a
      // single bad hand-edit can't make every generic ACP agent
      // unresolvable. Full AIP-45 validation happens later, at
      // `acpHandleFromSpec` time, with precise field-level messages.
      if (cfg.acpAgents !== undefined) {
        cfg.acpAgents = sanitizeAcpAgents(cfg.acpAgents, target)
      }
      const deprecations = harnessConfigDeprecations(cfg)
      if (deprecations.length > 0) {
        const contentHash = hashConfigContent(raw)
        if (warnedDeprecatedConfigHashes.get(target) !== contentHash) {
          warnedDeprecatedConfigHashes.set(target, contentHash)
          for (const line of deprecations) console.warn(`[runtime/config] ${target}: ${line}`)
        }
      }
      const validation = validateConfig(cfg)
      if (!validation.ok) {
        const contentHash = hashConfigContent(raw)
        if (warnedInvalidConfigHashes.get(target) !== contentHash) {
          warnedInvalidConfigHashes.set(target, contentHash)
          const shown = validation.issues.slice(0, 5)
          const more = validation.issues.length > shown.length ? ` (+${validation.issues.length - shown.length} more)` : ""
          console.warn(
            `[runtime/config] ${target}: ${validation.issues.length} schema issue(s): ${shown.join("; ")}${more}`,
          )
        }
      }
      return cfg
    }
    console.warn(
      `[runtime/config] ${target}: top-level value is not an object — ignoring`,
    )
    return {}
  } catch (err) {
    // ENOENT is the common case; only warn on other shapes.
    const code = (err as NodeJS.ErrnoException).code
    if (code && code !== "ENOENT") {
      console.warn(
        `[runtime/config] failed to read ${target}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
    return {}
  }
}

/**
 * Write config.json atomically (tmp + rename) so a concurrent
 * `agentproto config edit` can't half-truncate the file. Writes
 * `next` AS-IS — callers are expected to pass the full desired
 * state (loaded the existing config, mutated, passed it back).
 *
 * Earlier versions deep-merged with the on-disk file, but that made
 * deletions impossible: `setConfigKey(cfg, "x", undefined)` would
 * remove the key from memory, then the deep-merge would silently
 * re-add it from disk. The current design trusts the caller's
 * snapshot and uses atomic rename for crash safety.
 */
export async function saveConfig(
  next: AgentprotoConfig,
  path?: string,
): Promise<void> {
  const target = path ?? CONFIG_FILE_PATH()
  const payload = { ...next, version: CONFIG_VERSION }
  const dir = dirname(target)
  await fs.mkdir(dir, { recursive: true })
  const tmp = `${target}.tmp`
  await fs.writeFile(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8")
  await fs.rename(tmp, target)
}

/** Split a dotted key into path segments. `models.<role>` is the one
 *  exception: role names are themselves dotted (`review.pr`), so everything
 *  after `models.` is a single segment. */
export function splitConfigPath(dotted: string): string[] {
  if (dotted.startsWith("models.") && dotted.length > "models.".length) {
    return ["models", dotted.slice("models.".length)]
  }
  return dotted.split(".")
}

/**
 * Read a dot-notation key (`daemon.port`) out of a config. Returns
 * `undefined` when any segment is missing.
 */
export function getConfigKey(
  cfg: AgentprotoConfig,
  dotted: string,
): unknown {
  let cur: unknown = cfg
  for (const part of splitConfigPath(dotted)) {
    if (cur == null || typeof cur !== "object") return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

/**
 * Set a dot-notation key in a config. Returns a new object — does
 * NOT mutate. Creates intermediate objects as needed. Setting
 * `value: undefined` is treated as a delete.
 */
export function setConfigKey(
  cfg: AgentprotoConfig,
  dotted: string,
  value: unknown,
): AgentprotoConfig {
  const parts = splitConfigPath(dotted)
  const out: AgentprotoConfig = { ...cfg }
  let cur: Record<string, unknown> = out as Record<string, unknown>
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i]!
    const next = cur[k]
    if (next && typeof next === "object" && !Array.isArray(next)) {
      cur[k] = { ...(next as Record<string, unknown>) }
    } else {
      cur[k] = {}
    }
    cur = cur[k] as Record<string, unknown>
  }
  const leaf = parts[parts.length - 1]!
  if (value === undefined) {
    delete cur[leaf]
  } else {
    cur[leaf] = value
  }
  return out
}

/**
 * Deep merge — objects are recursively combined, everything else
 * (arrays, primitives) is replaced wholesale by `b`. Mirrors what
 * `Object.assign({}, a, b)` does for shallow keys.
 */
function deepMerge<A extends Record<string, unknown>, B extends Record<string, unknown>>(
  a: A,
  b: B,
): A & B {
  const out: Record<string, unknown> = { ...a }
  for (const [k, v] of Object.entries(b)) {
    const cur = out[k]
    if (
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      cur &&
      typeof cur === "object" &&
      !Array.isArray(cur)
    ) {
      out[k] = deepMerge(
        cur as Record<string, unknown>,
        v as Record<string, unknown>,
      )
    } else {
      out[k] = v
    }
  }
  return out as A & B
}
