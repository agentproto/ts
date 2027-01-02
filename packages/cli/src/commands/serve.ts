/**
 * `agentproto serve [--workspace <dir>] [--port <n>] [--connect <wss>]`
 *
 * The single canonical agentproto daemon. Boots a local gateway
 * (HTTP + MCP server + sessions registry + workspace fs +
 * heartbeat) on `--port` (default 18790), and OPTIONALLY opens an
 * outbound WebSocket tunnel to a host (Acme-shaped API) when
 * `--connect <url>` is set. With or without the tunnel:
 *
 *   - HTTP /sessions, /sessions/agent, /sessions/:id/* routes work
 *   - MCP tools (agent_start, agent_prompt, …) are
 *     reachable via the daemon's /mcp transport
 *   - the LocalDaemonSessionsCard in acme-web sees every spawn
 *
 * When the tunnel is up, every tunnel-driven spawn is also adopted
 * into the gateway's sessions registry via the
 * `createTunnelServer.onChildSpawned` hook, so an operator
 * dispatching from the cloud lands in the same /sessions list as a
 * user spawning locally — single source of truth for what's running
 * on the user's machine.
 *
 * Replaces the old `playground/scripts/gateway.ts` for production
 * use (the playground keeps its own script for the MCP CRUD
 * doctype demo). v1 reuses createGateway with empty specs + a
 * noop heartbeat; the playground variant adds toolSpec/agentSpec/
 * etc. for its specific spec-authoring use case.
 *
 * Reconnect-with-backoff is built in for the tunnel. The local
 * gateway stays up across reconnects — only the tunnel cycles.
 *
 * Authorization: v0 trusts every spawn frame the host sends — there
 * is no policy file. Future work will gate spawn requests on a
 * `~/.agentproto/policy.toml` allowlist (see project_agentproto_repos
 * memory). The token is the only access control today.
 */

import { clearStopMarker, writeCliJson } from "./daemon/contract.js"
import { agentprotoHome } from "@agentproto/runtime/agentproto-home"
import { nonLoopbackBindAuthError } from "@agentproto/runtime"
import { parseArgs } from "node:util"
import { resolveEffortOption } from "./_effort-option.js"
import { resolveDaemonPort } from "../daemon-target.js"
import { buildRuntimeStartOptions } from "./serve/runtime-start-options.js"
import { projectMcpTransports } from "./serve/mcp-transports.js"
import { hostname, userInfo } from "node:os"
import { resolve as resolvePath } from "node:path"
import { promises as fs } from "node:fs"
import { randomUUID } from "node:crypto"
import * as childProc from "node:child_process"
import {
  readHost,
  isExpired,
  formatExpiry,
} from "../util/credentials.js"
import { refreshTunnelToken } from "../util/tunnel-token-refresh.js"
import { loadNodePtyFactory, type PtyFactory } from "../util/pty-factory.js"
import { DISK_LOST_EXIT_CODE, missingVolume, startDiskLossWatch, waitForVolume } from "../util/disk-loss-watch.js"
import {
  makeWorktreeProvisioner,
  makeWorktreeStatusLister,
  makeWorktreeGcRunner,
  makeWorktreeAutoReclaimer,
  makeSandboxCheckpointReclaimer,
  makeSandboxCheckpointGcRunner,
  makeOpenPrResolver,
  makePrStateResolver,
  makePrTextReader,
} from "./worktree.js"
import {
  makeBranchGcOperatorApprover,
  makeBranchGcRestorer,
  makeBranchGcRunner,
  makeBranchGcVerdictReader,
  makeBranchGcVerdictRecorder,
} from "./branch.js"
import { installDaemonLogTimestamps } from "./_log-timestamps.js"
import { installDaemonLogRotation } from "./_log-rotation.js"
import { reconcileReactionsAtBoot } from "./serve-boot-reactions.js"
import { resolveServeFrameAncestors } from "./serve-frame-ancestors.js"
import { systemPromptCapsFor } from "./system-prompt-caps.js"
import { guardDaemonNode } from "../node-version-guard.js"
import { CONFIG_FILE_PATH, loadConfig } from "@agentproto/runtime/config"
import { applyServeEnv, compareDaemonEnv, resolveServeDaemonConfig } from "./daemon/environment.js"
import {
  loadWorkspacesConfig,
  findWorkspaceByPath,
} from "@agentproto/runtime/workspaces-config"
import {
  createTunnelServer,
  wrapWebSocket,
  connectSinkE2E,
  type FrameSink,
  type E2eFrameSink,
} from "@agentproto/acp/tunnel"
import {
  startTunnelHandshake,
  encodeTunnelMessage,
  decodeTunnelAccept,
  DEFAULT_PAIR_PAGE,
} from "@agentproto/secrets/pairing"
import {
  createGateway,
  createPairingRegistry,
  createHostRegistry,
  createJoinTokenRegistry,
  createReconnectLogGate,
  sweepStaleRuntimeMetas,
  sweepStaleDaemonRegistry,
  bucketsServedByOtherLiveDaemons,
  resolveBucketSlug,
  unlinkRuntimeMeta,
  injectProviderKeysIntoEnv,
  setMcpCredentialDeps,
  resolveDeferredToolsGatewayOption,
  reconcileSandboxLedger,
  makeSandboxResolver,
  makeSandboxCredsStore,
  defaultBrowserAdapterResolution,
  loadBrowserObserverModule,
  resolveEffectiveLlmEndpointFlag,
  servingCliCommand,
  setServingCli,
  type AgentAdapterResolver,
  type AdapterAuthDescriptor,
  type GatewayHandle,
  createHostGrantPolicy,
  type PairingChannelContext,
  type PairingChannelHandle,
  type HostRegistry,
  type JoinTokenRegistry,
  createTerminalUsageReaders,
  runGh,
  installProcessCrashGuard,
  writeDaemonProcessRecord,
  unlinkDaemonProcessRecord,
  readDaemonProcessRecord,
  resolveProcessGroupId,
  reapOrphanedProcessGroup,
} from "@agentproto/runtime"
import { dropDesktopCommandGuardEnv } from "@agentproto/runtime/command-guard-env"
import { setGhExecutor } from "@agentproto/worktree"
import { CatalogProviderSchema, type CatalogProvider } from "@agentproto/model-catalog"
import { loadOrCreateIdentity } from "@agentproto/secrets/identity"
import { buildDaemonTunnelServerOptions, pairedOriginOf, pairingPublicBase } from "../util/tunnel-serve.js"
import { color, printBootBanner, resolveSessionTokenMode } from "../util/boot-banner.js"

import { join as joinPath } from "node:path"
import {
  CredentialBroker,
  KeychainStore,
  getAuthProvider,
  registerAuthProvider, sharedSlotNote } from "@agentproto/auth"
import {
  buildBrokerProvider,
  loadAuthProviders,
} from "../util/auth-providers-store.js"
import { registerCatalogOverlay } from "@agentproto/model-catalog/overlay"
import { loadCachedCatalogVoices } from "../provider-catalog.js"
import {
  agentCliSupportsHostContextIsolation,
  countUnneededKeys,
  createAgentCliRuntime,
  isAgentEnvFilterForced,
  resolveAgentEnvFilterMode,
  RuntimeConfigError,
  nativeToolsOffProblem,
} from "@agentproto/harness"
import { readHermesUsage } from "@agentproto/adapter-hermes"
import { readOpenCodeUsage } from "@agentproto/adapter-opencode"
import { registerBuiltinSubaccountProviders } from "../util/subaccount-providers.js"
import { registerBuiltinReauthAdapters } from "../reauth/register.js"
import { readClaudeCodeUsage } from "@agentproto/adapter-claude-code"
import { driverSpec } from "@agentproto/driver"
import {
  resolveAdapter,
} from "../registry/resolve.js"
import { installAdapter } from "../registry/install-driver.js"
import { createIsolatedDiscovery } from "../registry/isolated-discovery.js"
import { cliInstallSource, resolveCliEntry } from "../registry/install-source.js"
import { readVibeUsage } from "../registry/vibe-usage.js"
import WebSocket from "ws"

interface ServeOpts {
  /** Workspace dir. Defaults to cwd. */
  workspace: string
  /** Local HTTP port. Default 18790. */
  port: number
  /** Bind addr. Default 127.0.0.1. */
  bind: string
  /** Optional cloud WS URL. When unset, daemon runs local-only. */
  connect?: string
  token?: string
  label: string
  /** Initial reconnect delay in ms; doubled on each failure up to 30s. */
  reconnectMinMs?: number
  reconnectMaxMs?: number
  /** Extra Origin patterns trusted to drive mutating /sessions/* routes
   *  + the PTY WS without a Bearer token. Localhost is always trusted
   *  by default; add production origins via repeatable `--allow-origin`. */
  allowedOrigins?: readonly string[]
  /** When true, drop the localhost-wildcard default. Only `allowedOrigins`
   *  is honoured. Useful for hardened / shared-host setups. */
  strictOrigins?: boolean
  /** Validated extra `frame-ancestors` sources for the app page (config
   *  `daemon.frameAncestors`), added to the built-in VS Code schemes. */
  frameAncestors?: readonly string[]
  /** `daemon.mcpAppSandbox`, passed through to the runtime. */
  mcpAppSandbox?: { mode?: "subdomain" | "port" | "off"; port?: number; publicOrigin?: string }
  /** Bearer token gating the gateway at boot. When set, the daemon
   *  starts already gated (mode "bearer") instead of the default
   *  open (mode "none") — no `remote_enable` call needed, and the
   *  token is stable across restarts. See `daemon.authToken` in
   *  config.json. */
  authToken?: string
  /** Opt into E2E-encrypting the outbound tunnel (config `tunnel.e2e`). When
   *  set (and a `token` is present), the daemon negotiates a token-authenticated
   *  handshake with the host and wraps the tunnel in an AEAD box. Falls back to
   *  plaintext against a host that doesn't advertise e2e. */
  e2e?: boolean
}

const SERVE_USAGE = `agentproto serve — run the local agentproto daemon

Usage:
  agentproto serve [options]

Options:
  --profile <name>            bundle from ~/.agentproto/config.json profiles[]
  --workspace <dir>           workspace root (default: cwd)
  --port <n>                  local HTTP port (default: 18790)
  --bind <ip>                 bind address (default: 127.0.0.1)
  --connect <url>             cloud WS URL to relay spawns to (default: off)
  --token <jwt>               tunnel auth token (or $AGENTPROTO_TOKEN, or config)
  --label <name>              host label shown in the cloud UI
  --allow-origin <url>        trusted Origin (repeatable; localhost always trusted)
  --auth-token <token>        bearer token gating the gateway (or config daemon.authToken)
  --interactive, -i           interactive mode
  --help, -h                  print this usage and exit

Boots the local gateway (HTTP + MCP server + sessions registry) on --port.
With --connect, also opens an outbound WS tunnel to the host so cloud-driven
spawns land in the same /sessions list as local ones.

Examples:
  agentproto serve                                   # local-only daemon on :18790
  agentproto serve --connect wss://example.com/api/v1/agentproto/tunnel
  agentproto serve --profile prod --workspace ~/code/my-app
`

export async function runServe(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(SERVE_USAGE)
    return 0
  }
  // First: nothing below may read, or pass on, a desktop shell's guard env.
  dropDesktopCommandGuardEnv()
  const nodeRefusal = guardDaemonNode()
  if (nodeRefusal !== null) return nodeRefusal
  // Install the process-level crash guard as early as possible. An uncaught
  // exception logs its stack; the known-benign best-effort socket-option
  // failures (undici calling an unsupported setTypeOfService) keep the daemon
  // running; anything else runs the synchronous child teardown, then exits
  // non-zero so a real bug is never swallowed. Unhandled rejections are
  // logged and routed through the same fatal path.
  installProcessCrashGuard()
  // Worktree forge calls (`gh` via GhCliForgeClient) are the daemon's GitHub
  // egress too: route them through the labelled, counted runner.
  setGhExecutor(async (args, cwd, opts) => {
    const r = await runGh(args, {
      caller: "worktree:forge",
      cwd,
      timeoutMs: opts?.timeoutMs ?? 120_000,
      ...(opts?.env ? { env: opts.env } : {}),
      ...(opts?.stdin !== undefined ? { input: opts.stdin } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    })
    if (r.errorCode) throw new Error(r.errorMessage ?? r.errorCode)
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }
  })
  // Daemon.log correlation — when our output is redirected into
  // `~/.agentproto/daemon.log` (launchd / the Windows launcher / a terminal
  // pipe), prefix every line with its ISO-8601 write moment so logs
  // correlate across restarts. Interactive runs (TTY) stay unprefixed.
  installDaemonLogTimestamps()
  // Keep `~/.agentproto/daemon.log` bounded without renaming it out from
  // under the service manager's open descriptor: rotate in place once before
  // the server listens, then check the size every 10 minutes.
  await installDaemonLogRotation({ path: joinPath(agentprotoHome(), "daemon.log") })
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: {
      connect: { type: "string", short: "c" },
      token: { type: "string", short: "t" },
      label: { type: "string", short: "l" },
      workspace: { type: "string", short: "w" },
      port: { type: "string", short: "p" },
      bind: { type: "string", short: "b" },
      "allow-origin": { type: "string", multiple: true },
      "auth-token": { type: "string" },
      interactive: { type: "boolean", short: "i" },
      profile: { type: "string" },
    },
  })

  // Load ~/.agentproto/config.json once and fall back through it for
  // every knob below. Order: CLI flag → env var → config.json →
  // hardcoded default. Errors during read are non-fatal — the file
  // is optional. Resolves to an empty object when missing.
  const configPath = CONFIG_FILE_PATH()
  const cfg = await loadConfig(configPath)

  // ── Profile resolution ─────────────────────────────────────────
  // `--profile <name>` (or `activeProfile` in config.json) picks a
  // named bundle from `profiles[name]` and shallow-merges it OVER the
  // top-level daemon/tunnel. A profile only needs to declare the
  // fields that differ from the top-level (typically tunnel.host +
  // tunnel.token); everything else falls through.
  //
  // Explicit `--profile <name>` is fatal if the profile doesn't
  // exist (better than silently using top-level defaults — that
  // path led to "why is it connecting to prod?" head-scratching).
  // An `activeProfile` pointing at a missing profile only warns,
  // since the user may have just deleted it.
  const profileName = values.profile ?? cfg.activeProfile
  const profile = profileName ? cfg.profiles?.[profileName] : undefined
  if (values.profile && !profile) {
    process.stderr.write(
      `agentproto serve: profile "${values.profile}" not found in ` +
        `~/.agentproto/config.json. Available: ${
          cfg.profiles ? Object.keys(cfg.profiles).join(", ") || "(none)" : "(no profiles block)"
        }\n`
    )
    return 2
  }
  if (cfg.activeProfile && !values.profile && !profile) {
    process.stderr.write(
      `agentproto serve: ⚠ activeProfile="${cfg.activeProfile}" but no matching ` +
        `entry in profiles[]; falling back to top-level config.\n`
    )
  }
  if (profile && process.stdout.isTTY) {
    process.stdout.write(
      `agentproto serve: using profile "${profileName}"\n`
    )
  }

  // A service launcher supplies its configured values before exec. A
  // foreground invocation fills only the gaps in the caller's environment.
  const cfgDaemon = resolveServeDaemonConfig(cfg, values.profile)
  applyServeEnv({ daemon: cfgDaemon })
  dropDesktopCommandGuardEnv()

  // Arguments, config and profile are valid: this serve is going to run. A
  // daemon that boots is not "stopped on purpose" any more, and a GUI shell
  // finds this CLI through `cli.json` (both best effort). A serve that failed
  // above never gets here, so it cannot erase the user's stop.
  await clearStopMarker()
  await writeCliJson()

  const discovery = createIsolatedDiscovery()
  const cfgTunnel = { ...(cfg.tunnel ?? {}), ...(profile?.tunnel ?? {}) }
  const cfgFeatures = { ...(cfg.features ?? {}), ...(profile?.features ?? {}) }

  // Workspace defaults: --workspace > config.json > cwd. Validated
  // below — must exist + be a directory + be writable (the daemon writes
  // `<workspace>/.agentproto/*`; launchd's default cwd is `/`).
  const configuredWorkspace = values.workspace ?? cfgDaemon.workspace
  const workspace = resolvePath(configuredWorkspace ?? process.cwd())
  // Someone at a terminal is told at once; a supervised daemon waits.
  if (process.stdin.isTTY) {
    const volume = missingVolume(workspace)
    if (volume !== undefined) {
      process.stderr.write(
        `agentproto serve: --workspace "${workspace}" is on ${volume}, which is not mounted.\n` +
          `  Mount it, then start again.\n`,
      )
      return 2
    }
  } else {
    await waitForVolume(workspace)
  }
  try {
    const stat = await fs.stat(workspace)
    if (!stat.isDirectory()) {
      process.stderr.write(
        `agentproto serve: --workspace "${workspace}" is not a directory.\n`
      )
      return 2
    }
  } catch {
    process.stderr.write(
      `agentproto serve: --workspace "${workspace}" does not exist.\n` +
        `  Create it first: mkdir -p "${workspace}"\n`
    )
    return 2
  }
  if (workspace === resolvePath("/")) {
    process.stderr.write(
      `agentproto serve: refusing to use workspace "/" (not writable for .agentproto state).\n` +
        `  Configure one: agentproto config set daemon.workspace "$HOME"\n` +
        `  Or pass --workspace <dir>.\n`,
    )
    return 2
  }
  const wOk = (fs.constants as { W_OK?: number }).W_OK ?? 2
  const targets = [workspace, workspace.replace(/\/+$/, "") + "/.agentproto"]
  for (const target of targets) {
    try {
      await fs.access(target, wOk)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (target !== workspace && code === "ENOENT") continue
      process.stderr.write(
        `agentproto serve: workspace "${workspace}" is not writable; agentproto needs <workspace>/.agentproto for state/logs.\n` +
          `  Configure a writable workspace: agentproto config set daemon.workspace "$HOME"\n`,
      )
      return 2
    }
  }

  let port: number
  try {
    port = resolveDaemonPort({
      ...(values.port !== undefined ? { flagPort: values.port } : {}),
      env: process.env,
      ...(typeof cfgDaemon.port === "number" ? { configPort: cfgDaemon.port } : {}),
    }).port
  } catch (err) {
    process.stderr.write(`agentproto serve: ${err instanceof Error ? err.message : String(err)}.\n`)
    return 2
  }

  // Default label is informative — the host's UI shows it next to
  // every spawn so users know which laptop is executing what.
  const label = values.label ?? cfgDaemon.label ?? `${userInfo().username}@${hostname()}`

  // tunnel.host + tunnel.autoconnect from config feed --connect when
  // the user hasn't passed one. autoconnect=false leaves it CLI-only.
  const connectFlag =
    values.connect ??
    (cfgTunnel.autoconnect && cfgTunnel.host ? cfgTunnel.host : undefined)

  // Token resolution precedence:
  //   1. --token <jwt>            — explicit override
  //   2. $AGENTPROTO_TOKEN        — env, useful for CI / docker
  //   3. config.json `tunnel.token` (or profile.tunnel.token) — set
  //      via `agentproto config set tunnel.token` or hand-edited.
  //      Profiles use this so a per-environment token lives next to
  //      its host without the credentials.json host-key footgun.
  //   4. ~/.agentproto/credentials.json[host] — `agentproto auth login`
  //
  // Step 4 only applies when --connect is set (we have a host to look up).
  // An expired credential is renewed via a silent, ceremony-free refresh
  // (`refreshTunnelToken` → device-code engine's `refreshOnly` mode) when a
  // cached `refresh_token` makes that possible; otherwise we warn and fall
  // back to the stale token, letting the host reject the connect — a
  // clearer failure than a daemon that silently blocks on an interactive
  // ceremony (print code, open a browser, poll) it'll never get a response to.
  let token: string | undefined =
    values.token ?? process.env.AGENTPROTO_TOKEN ?? cfgTunnel.token
  if (!token && connectFlag) {
    const cred = await readHost(connectFlag)
    if (cred) {
      let refreshed: string | null = null
      if (isExpired(cred)) {
        refreshed = await refreshTunnelToken(connectFlag, cred)
        if (refreshed) {
          process.stdout.write(
            `agentproto serve: silently refreshed expired credentials for ${connectFlag}\n`
          )
        } else {
          process.stderr.write(
            `agentproto serve: ⚠ credentials for ${connectFlag} are expired (${formatExpiry(cred)}) and could not be silently refreshed. ` +
              `Re-run \`agentproto auth login --host ${connectFlag}\`.\n`
          )
        }
      }
      token = refreshed ?? cred.token
      if (!refreshed) {
        process.stdout.write(
          `agentproto serve: using token from credentials.json (${formatExpiry(cred)})\n`
        )
      }
    }
  }

  // `--allow-origin <url>` is repeatable. parseArgs gives us a string[]
  // when `multiple: true` is set. Origins are merged with config's
  // daemon.allowedOrigins so CLI flags ADD to (not replace) the config.
  const allowOriginRaw = values["allow-origin"]
  const cliOrigins = Array.isArray(allowOriginRaw) ? allowOriginRaw : []
  const cfgOrigins = Array.isArray(cfgDaemon.allowedOrigins)
    ? cfgDaemon.allowedOrigins
    : []
  const merged = [...new Set([...cfgOrigins, ...cliOrigins])]
  const allowedOrigins = merged.length > 0 ? merged : undefined

  const frameAncestors = resolveServeFrameAncestors(
    cfgDaemon.frameAncestors,
    line => process.stderr.write(line),
  )

  // Auth token: --auth-token > config.json daemon.authToken. Unset ⇒
  // no `authToken` in ServeOpts ⇒ gateway boots with auth mode "none",
  // identical to today's behaviour. This is independent of `remote_enable`
  // (RemoteController's ephemeral quick-tunnel token), which still wins
  // when active — see the `auth` getter passed to `createGateway` in
  // `@agentproto/runtime`.
  const authToken = values["auth-token"] ?? cfgDaemon.authToken

  const opts: ServeOpts = {
    workspace,
    port,
    bind: values.bind ?? cfgDaemon.bind ?? "127.0.0.1",
    ...(connectFlag ? { connect: connectFlag } : {}),
    ...(token ? { token } : {}),
    label,
    ...(allowedOrigins ? { allowedOrigins } : {}),
    ...(cfgDaemon.strictOrigins === true ? { strictOrigins: true } : {}),
    ...(frameAncestors ? { frameAncestors } : {}),
    ...(cfgDaemon.mcpAppSandbox ? { mcpAppSandbox: cfgDaemon.mcpAppSandbox } : {}),
    ...(authToken ? { authToken } : {}),
    ...(cfgTunnel.e2e === true ? { e2e: true } : {}),
  }

  const bindAuthErr = nonLoopbackBindAuthError({
    bind: opts.bind,
    authConfigured: typeof authToken === "string" && authToken.length > 0,
    fixCommand: "agentproto serve --auth-token <token> (or set AGENTPROTO_AUTH_TOKEN)",
    fixConfigKey: "daemon.authToken",
  })
  if (bindAuthErr) {
    process.stderr.write(`agentproto serve: ${bindAuthErr}\n`)
    return 2
  }

  // E2E requested but no token to authenticate the handshake against — the
  // whole scheme binds to the shared `tunnel.token`, so without one we cannot
  // encrypt. Warn and stay plaintext (the connect itself needs a bearer anyway,
  // so this is a misconfiguration guard, not a normal path).
  if (opts.e2e && !opts.token) {
    process.stderr.write(
      `agentproto serve: ⚠ tunnel.e2e is set but no tunnel token is available — ` +
        `E2E needs the shared token to authenticate. Continuing without encryption.\n`,
    )
    delete opts.e2e
  }

  // ── orphan reap + process record ──
  // A previous instance under the same port may have died (crash, SIGKILL,
  // OOM) leaving its adapters and stdio MCP servers orphaned under PID 1.
  // The record it wrote at ITS startup names its pid and process group; reap
  // only processes in that group whose parent is 1, then record this
  // instance's own identity for the next start. Best-effort: neither step
  // ever gates boot.
  try {
    const previous = readDaemonProcessRecord(agentprotoHome(), opts.port)
    if (previous) {
      reapOrphanedProcessGroup(previous, {
        currentPid: process.pid,
        currentPgid: resolveProcessGroupId(process.pid),
        log: line => process.stderr.write(`${color.dim}${line}${color.reset}\n`),
      })
    }
  } catch {
    // best-effort, a reap failure must never stop the daemon starting
  }

  // ── provider keys ──
  // Inject any keys stored via `agentproto auth provider set` into this
  // process's env BEFORE the gateway boots, so every spawned adapter
  // (mastra-agent's Mastra gateway, hermes/opencode routers) inherits
  // them. Explicit env always wins (a `FOO_API_KEY=… serve` or CI secret
  // is never overwritten). Best-effort; a missing/locked store is non-fatal.
  try {
    const injected = await injectProviderKeysIntoEnv(process.env)
    if (injected.length > 0) {
      process.stderr.write(
        `${color.dim}loaded ${injected.length} provider key(s) from store: ${injected.join(", ")}${color.reset}\n`,
      )
    }
  } catch {
    // providers.json missing / unreadable — env-only operation is fine.
  }

  // Live-on-setup catalog overlay: fold any cached provider catalogs
  // (~/.agentproto/catalog/*.json, written by `auth provider set`) over the
  // committed model-catalog baseline. AVAILABILITY only (account-specific
  // voices); pricing stays pinned in the package. Best-effort and additive.
  try {
    const voices = await loadCachedCatalogVoices()
    if (voices.length > 0) {
      registerCatalogOverlay({ voice: voices })
      process.stderr.write(
        `${color.dim}loaded ${voices.length} catalog voice(s) from live-on-setup cache${color.reset}\n`,
      )
    }
  } catch {
    // No cache / unreadable — the committed baseline serves on its own.
  }

  // ── adapter resolver (powers MCP agent_start) ──
  // Wires the cli's adapter registry into the gateway's
  // /sessions/agent route + the agent_start MCP tool.
  // When unwired, those routes return 501 with a clear message.
  const resolveAgentAdapter: AgentAdapterResolver = async slug => {
    try {
      const adapter = await resolveAdapter(slug)
      const runtime = createAgentCliRuntime(adapter.handle)
      // Project the manifest's billing-auth fields into the descriptor the
      // runtime resolver reads (DECISION 3). `provider` is validated against
      // the catalog enum here (the driver types it as a plain string to stay
      // catalog-decoupled) — an unrecognized value narrows to undefined so the
      // resolver falls back to model-derivation rather than trusting a typo.
      const providerParse = adapter.handle.provider
        ? CatalogProviderSchema.safeParse(adapter.handle.provider)
        : undefined
      // The adapter's OWN declared per-model billing provider
      // (`models.allowed[].provider`) — authoritative for a model-derived-
      // api-key adapter (no fixed `provider` above) whose declared model
      // otherwise falls through to the GLOBAL catalog's (possibly
      // different) routing for the same id (D3: pi bills
      // `moonshotai/kimi-k2.7-code` via `moonshot`; the catalog routes that
      // id to `openrouter`). Same catalog-enum validation as `provider`
      // above — an unrecognized string is dropped, never guessed.
      const modelProviders: Record<string, CatalogProvider> = {}
      for (const entry of adapter.handle.models?.allowed ?? []) {
        if (typeof entry === "string" || !entry.provider) continue
        const parsed = CatalogProviderSchema.safeParse(entry.provider)
        if (parsed.success) modelProviders[entry.id] = parsed.data
      }
      const authDescriptor: AdapterAuthDescriptor = {
        ...(providerParse?.success ? { provider: providerParse.data } : {}),
        ...(adapter.handle.authEnforce ? { authEnforce: adapter.handle.authEnforce } : {}),
        ...(adapter.handle.authSubscription
          ? { authSubscription: adapter.handle.authSubscription }
          : {}),
        ...(adapter.handle.modelDerivedApiKey
          ? { modelDerivedApiKey: adapter.handle.modelDerivedApiKey }
          : {}),
        ...(adapter.handle.gatewayAuth ? { gatewayAuth: adapter.handle.gatewayAuth } : {}),
        ...(Object.keys(modelProviders).length > 0 ? { modelProviders } : {}),
      }
      // An AIP-45 manifest declaring `systemPrompt` (`acp-meta` /
      // `inline-config` / `argv` / `env-file`) means `start({
      // appendSystemPrompt })` really lands the text in the harness's own
      // system prompt — the runtime then skips its first-prompt prefix +
      // warning fallback. hermes is conditional: its channel IS the
      // agentproto hermes plugin, so it only counts while that plugin is
      // installed AND enabled (evaluated on every resolve — see
      // `system-prompt-caps.ts`, which owns the rule and the fallback
      // reason).
      const systemPromptCaps = systemPromptCapsFor(
        slug,
        adapter.handle.systemPrompt,
        process.env,
      )
      return {
        async startSession(startInput) {
          const { mode, options, model, effort } = startInput
          // Build config.options only when there's something to set — an
          // empty object would pass undefined validation but trips the
          // "no declared options" early-return in composeSpawn. Caller-
          // supplied `options` (AIP-45 option ids, e.g. hermes' `skills`)
          // seed the map first; the dedicated `model`/`effort` fields win
          // on collision since those have their own ACP-level handling
          // elsewhere and predate the generic `options` map.
          const optionOverrides: Record<string, boolean | number | string> = {
            ...options,
          }
          if (model) optionOverrides.model = model
          if (effort) {
            // Harnesses name the effort axis differently (codex declares
            // `reasoning_effort`); resolve the declared id and clamp levels
            // its enum does not know. An explicit effort pinned on a
            // harness with no effort axis must fail clearly, never vanish.
            const declaredOptions = adapter.handle.options ?? []
            const mapped = resolveEffortOption(declaredOptions, effort)
            if (!mapped) {
              const known = declaredOptions.map(o => o.id).join(", ") || "(none)"
              throw new RuntimeConfigError(
                "unknown_option",
                "config.effort",
                `Harness '${adapter.handle.id}' declares no effort option ` +
                  `(expected 'effort' or 'reasoning_effort'); cannot apply ` +
                  `effort '${effort}'. Known options: ${known}`
              )
            }
            optionOverrides[mapped.id] = mapped.value
          }
          // composeSpawn validates `mode` against the manifest's declared
          // `modes` and throws RuntimeConfigError on an unknown id — for an
          // adapter with no `modes` at all (hermes) that means ANY `mode`
          // value fails the spawn rather than being silently ignored, so
          // callers should only pass `mode` for adapters known to declare it.
          const config: {
            mode?: string
            options?: Record<string, boolean | number | string>
          } = {}
          if (mode) config.mode = mode
          if (Object.keys(optionOverrides).length > 0) config.options = optionOverrides
          return runtime.start(buildRuntimeStartOptions(startInput, config))
        },
        // Every agent-cli arm except `proprietary` (which owns its own
        // process) wraps its spawn through the OS sandbox, where zones apply.
        supportsFsZones: adapter.handle.protocol !== "proprietary",
        closesLocalPorts: adapter.handle.protocol !== "proprietary" && adapter.handle.needsLocalServer !== true,
        supportsCommandSandboxWrites: adapter.handle.protocol !== "proprietary",
        supportsHostContextIsolation: agentCliSupportsHostContextIsolation(slug),
        // A declared channel is real unless a conditional one (hermes')
        // currently fails its live plugin check — plus its char budget and,
        // when declared-but-unusable, the reason the runtime's fallback
        // warning should name (`system-prompt-caps.ts`).
        ...systemPromptCaps,
        // Only adapters whose manifest declares `metadata.sessionSkills`
        // (a delivery dir the driver writes the imported skills into) take
        // part in per-session skill delivery. Gating on this keeps hermes'
        // opaque comma-joined `skills` option free of "unknown skill id"
        // warnings.
        deliversSessionSkills: adapter.handle.metadata?.sessionSkills !== undefined,
        // Only an adapter whose manifest names the option that takes an
        // AIP-42 AGENT.md path (`metadata.agentManifestOption`, mastra-agent
        // today) is handed the manifest itself; every other adapter gets it
        // projected onto spawn fields (agent-projection.ts).
        ...(typeof adapter.handle.metadata?.agentManifestOption === "string"
          ? { agentManifestOption: adapter.handle.metadata.agentManifestOption }
          : {}),
        commandPreview:
          `${adapter.handle.bin} ${(adapter.handle.bin_args ?? []).join(" ")}`.trim(),
        ...(slug === "hermes" ? { readUsage: (sid: string, ctx?: { configDir?: string }) => readHermesUsage(sid, ctx) } : {}),
        ...(slug === "opencode" ? { readUsage: (sid: string, ctx?: { cwd?: string; configDir?: string }) => readOpenCodeUsage(sid, ctx) } : {}),
        // claude-agent-acp's usage_update carries no input/output/cache
        // split — Claude Code's own transcript JSONL does.
        ...(slug === "claude-code"
          ? {
              readUsage: (sid: string, ctx?: { cwd?: string; configDir?: string }) =>
                readClaudeCodeUsage(sid, ctx),
            }
          : {}),
        // Vibe's ACP frames carry cumulative turn-end tokens and no reasoning
        // at all; its own journal has one usage block per completion,
        // reasoning included, written as each one lands.
        ...(slug === "mistral-vibe"
          ? {
              readUsage: (sid: string, ctx?: { cwd?: string; configDir?: string }) =>
                readVibeUsage(sid, ctx),
            }
          : {}),
        declaredOptions: (adapter.handle.options ?? []).map(o => ({
          id: o.id,
          type: o.type,
        })),
        authDescriptor,
        ...(adapter.handle.routeSelection
          ? { routeSelection: adapter.handle.routeSelection }
          : {}),
        ...(adapter.handle.models?.default
          ? { defaultModel: adapter.handle.models.default }
          : {}),
        ...(adapter.handle.capabilities?.resumable !== undefined
          ? { resumable: adapter.handle.capabilities.resumable }
          : {}),
        ...(adapter.handle.capabilities?.nativeTerminalResume === true
          ? { nativeTerminalResume: true }
          : {}),
        ...(adapter.handle.capabilities?.hooks !== undefined &&
        adapter.handle.capabilities.hooks.length > 0
          ? { nativeHooks: adapter.handle.capabilities.hooks }
          : {}),
        // AIP-72 `capabilities.memory.inject`: decides whether the spawn
        // digest rides the system prompt (memory-digest.ts in the runtime).
        ...(adapter.handle.capabilities?.memory?.inject !== undefined
          ? { memoryInject: adapter.handle.capabilities.memory.inject }
          : {}),
        ...(adapter.handle.capabilities?.memory?.capture !== undefined
          ? { memoryCapture: adapter.handle.capabilities.memory.capture }
          : {}),
        ...(nativeToolsOffProblem(adapter.handle) === undefined ? { nativeToolsOff: true as const } : {}),
        ...(nativeToolsOffProblem(adapter.handle, undefined, "web-search") === undefined
          ? { nativeToolsWebSearch: true as const }
          : {}),
        ...(adapter.handle.capabilities?.nativeToolSearch === true
          ? { nativeToolSearch: true }
          : {}),
        ...(adapter.handle.capabilities?.deferredToolDiscovery === true
          ? { deferredToolDiscovery: true }
          : {}),
        ...(adapter.handle.deprecated ? { deprecated: adapter.handle.deprecated } : {}),
        ...(adapter.handle.capabilities?.selfCommands?.length
          ? { selfCommands: [...adapter.handle.capabilities.selfCommands] }
          : {}),
        ...projectMcpTransports(adapter.handle.capabilities),
      }
    } catch (err) {
      console.warn(
        `[agentproto serve] resolveAgentAdapter('${slug}') failed: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
      return null
    }
  }

  // ── pty factory ──
  // Resolved once at boot and shared between the local gateway (powers
  // POST /sessions/terminal + the four terminal_start MCP
  // tools + the WS /sessions/:id/pty bridge) AND the tunnel server
  // below (cloud-driven spawns with pty:true on the spawn frame).
  // When node-pty is missing, the factory is null and both paths
  // gracefully degrade — PTY routes return 501 / the tunnel rejects
  // pty:true spawns.
  const ptyStatus = await loadNodePtyFactory()
  const spawnPty = ptyStatus.state === "ok" ? ptyStatus.factory : null

  // ── browser adapter resolver + lister (powers MCP start_browser / browser_adapter_list) ──
  const { resolveBrowserAdapter, listBrowserAdapters } = defaultBrowserAdapterResolution()

  // ── optional operator browser-observer module (AIP-63 section 7) ──
  // Operator environment only: never a tool argument, never a workspace file.
  // A failed load is logged loudly and the daemon boots without observers,
  // unless AGENTPROTO_BROWSER_OBSERVER_REQUIRED=1, which makes it fatal.
  const observerModule = process.env.AGENTPROTO_BROWSER_OBSERVER_MODULE?.trim()
  if (observerModule) {
    try {
      await loadBrowserObserverModule(observerModule, { log: msg => console.log(msg) })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`[agentproto serve] browser observer module NOT loaded: ${message}`)
      if (process.env.AGENTPROTO_BROWSER_OBSERVER_REQUIRED === "1") throw err
    }
  }

  // ── MCP credential broker (dependency-injected into runtime) ──
  // Runtime is intentionally auth-free; the CLI wires the broker here
  // so `agent_start.mcpServers[].credentialRef` resolves to an
  // Authorization header at spawn time. Failures (missing provider,
  // no keychain on non-macOS, expired credential) are caught by the
  // runtime overlay and logged as warnings — they never kill a spawn.
  const credentialBroker = new CredentialBroker({
    store: new KeychainStore(),
    getProvider: getAuthProvider,
  })
  // Sub-account providers (org / workspace / project pins on auth profiles):
  // the runtime resolves a pinned profile through this registry and never
  // imports a provider itself, so the daemon must register them before any spawn.
  await registerBuiltinSubaccountProviders()
  // Same registry pattern for the vendor logins the daemon can run itself (`/auth/logins`).
  await registerBuiltinReauthAdapters()
  // Re-register persisted broker auth-providers (`agentproto auth cred set …`)
  // onto the module-level registry the broker looks up by id — an unregistered
  // id throws, so without this every `credentialRef` would fail. Non-fatal: a
  // malformed def is skipped with a warning, never blocking daemon boot.
  try {
    const { providers } = await loadAuthProviders()
    for (const [id, def] of Object.entries(providers)) {
      try {
        registerAuthProvider(buildBrokerProvider(id, def))
      } catch (err) {
        console.warn(
          `[serve] skipping broker auth-provider "${id}": ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    }
  } catch (err) {
    console.warn(
      `[serve] could not load broker auth-providers: ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
  }
  // Imported-MCP secret seam (P1: used by import + resolveImportConnection + migrate-secrets). ref =
  // `<keychain path>#<account>`, e.g. `agentproto/mcp-import/<id>#header:Authorization`.
  const mcpSecretStore = new KeychainStore()
  const splitMcpSecretRef = (ref: string): { path: string; account: string } => {
    const i = ref.lastIndexOf("#")
    return i < 0 ? { path: ref, account: ref } : { path: ref.slice(0, i), account: ref.slice(i + 1) }
  }
  setMcpCredentialDeps({
    resolveMcpSecret: async (ref) => {
      const slot = splitMcpSecretRef(ref)
      const value = (await mcpSecretStore.read(slot))?.value
      if (value !== undefined) return value
      const note = await sharedSlotNote(
        slot,
        "enter the secret again (agentproto mcp import) or, for a connection, sign in again (agentproto mcp login).",
        mcpSecretStore,
      )
      if (note) throw new Error(`the stored secret for ${ref.split("#")[0]} is missing in this home.${note}`)
      return undefined
    },
    storeMcpSecret: async (ref, value) => {
      await mcpSecretStore.write(splitMcpSecretRef(ref), { value, kind: "pat" })
    },
    resolveMcpCredentialHeaders: ({ credentialRef, signal }) =>
      credentialBroker.resolveHeaders({
        path: credentialRef,
        audience: "mcp",
        signal,
      }),
    // Sandbox env-slug resolution (`agent_start.sandbox` inline specs'
    // `env.passthrough` / `env.auth.state.env`): resolve against the DAEMON
    // process's own environment — an explicit host decision, not the
    // `@agentproto/sandbox` default (`session-spawn.ts` deliberately never
    // falls back on its own). The operator who started `agentproto serve`
    // controls this env (e.g. CI exports CLAUDE_CODE_OAUTH_TOKEN /
    // GITHUB_TOKEN for the e2b reviewer box); a missing slug still fails the
    // boot loudly upstream.
    resolveSandboxSecret: async (slug) => process.env[slug] ?? null,
  })

  // ── E2E pairing registry ──
  // Built BEFORE createGateway (so it can wire the /pairings REST routes + the
  // pair_* MCP tools) but its `serve` callback captures `gateway` by reference
  // — invoked only at splice time, well after boot, so the binding is set. The
  // registry owns the crypto (offer store, handshake, pairings.json); the CLI
  // injects the ws `dial` and a `serve` that reuses the SAME createTunnelServer
  // config as `--connect` (buildDaemonTunnelServerOptions), plus the daemon's
  // own bearer so a peer-authenticated pairing passes mutating-route gates.
  // Identity is loaded lazily — a daemon that never pairs writes no identity file.
  const cfgPairing = cfg.pairing ?? {}
  let gateway: GatewayHandle
  const deviceSpawnAllow = cfgFeatures.deviceSpawnAllow === true
  // The one switch for per-pairing permissions: channel policy, grant storage
  // and session ownership. It stays off, with no setting to turn it on, until
  // a change of permissions also ends the streams that are already open.
  const hostGrantsEnabled: boolean = false
  const hostGrantPolicy = hostGrantsEnabled
    ? createHostGrantPolicy({
        enabled: true,
        spawnAllowed: async () => deviceSpawnAllow,
        readGrant: fingerprint => pairingRegistry.readHostGrant(fingerprint),
        workspaceFolder: async slug => (await loadWorkspacesConfig()).workspaces.find(workspace => workspace.slug === slug)?.path,
        getSession: id => gateway.sessions.get(id),
        listSessions: () => gateway.sessions.list({ includeArchived: true }),
        start: (args, launch) => gateway.startGrantedHostSession(args, launch),
      })
    : undefined
  const servePairedChannel = (sink: E2eFrameSink, ctx: PairingChannelContext): PairingChannelHandle => {
    const publicBase = ctx.daemonFingerprint
      ? pairingPublicBase(cfgPairing.pairPage ?? DEFAULT_PAIR_PAGE, ctx.daemonFingerprint)
      : undefined
    const server = createTunnelServer({
      sink,
      ...buildDaemonTunnelServerOptions({
        gateway,
        label: opts.label,
        spawnPty,
        announcedTools,
        // Inject the gateway's per-boot bearer so mutating /sessions routes
        // (no loopback bypass) work over the peer-authenticated pairing.
        injectAuthToken: gateway.token,
        // This channel's own recorded scope (device-inference gate) — never
        // anything the far end's hello claims, only what THIS pairing was
        // actually granted (see PairingChannelContext.scope's doc comment).
        ...(ctx.scope ? { pairingScope: ctx.scope, pairingFingerprint: ctx.fingerprint } : {}),
        // An ordinary pairing (the operator's own device) carries a paired-device proof (signed on the daemon side), per
        // request; a `host` pairing never does. A pairing still awaiting confirmation is
        // configured the same way: the registry's gate answers 403 to every request and drops
        // every other frame before the tunnel server sees them, until the operator confirms.
        ...(ctx.scope === undefined && pairedOriginOf(ctx.fingerprint) !== undefined
          ? { pairedProofOrigin: pairedOriginOf(ctx.fingerprint)! }
          : {}),
        // Where the pair page serves this daemon (`<fp>.<domain>/d/<fp>`), so
        // app pages and links stop pointing at 127.0.0.1.
        ...(publicBase ? { publicBase } : {}),
      }),
      ...(ctx.scope === "host" && hostGrantPolicy ? {
        authorizeFrame: frame => hostGrantPolicy.authorizeFrame(ctx.fingerprint, frame.t),
        routeHttp: request => hostGrantPolicy.routeHttp(ctx.fingerprint, request),
      } : {}),
      // Pairing channels are always E2E. Advertise bucket padding so a newer
      // peer pads; an older peer ignores the capability and stays unpadded.
      e2e: true,
      e2ePadding: true,
    })
    return { close: () => server.close() }
  }
  const pairingRegistry = createPairingRegistry({
    loadIdentity: () => loadOrCreateIdentity(joinPath(agentprotoHome(), "identity.json")),
    pairingsPath: joinPath(agentprotoHome(), "pairings.json"),
    manageHostGrants: hostGrantsEnabled,
    // Pass `pairing.rendezvous` through verbatim, including "" — the registry
    // treats an explicit "" as an opt-out from the hosted default (an absent
    // key falls back to it). Coercing "" away here would silently re-enable it.
    ...(cfgPairing.rendezvous !== undefined
      ? { defaultRendezvousUrl: cfgPairing.rendezvous }
      : {}),
    dial: daemonDialRendezvous,
    serve: servePairedChannel,
    log: line => process.stderr.write(`${color.dim}${line}${color.reset}\n`),
  })

  // ── HOST registry (reverse pairing, DEVICES-PLAN PR-C) ──
  // The "client" half of pair/v2, living daemon-side: `devices add` registers
  // another daemon as a driveable host, `devices status`/`exec` dial it on
  // demand. Unlike pairingRegistry this keeps no standing connections — reuses
  // the same `daemonDialRendezvous` dialer, but there's no `serve`/identity to
  // inject (a host registration carries no persistent identity of its own on
  // this side; `clientName` is just a self-reported label, same as `pair
  // accept`).
  const hostRegistry: HostRegistry = createHostRegistry({
    hostsPath: joinPath(agentprotoHome(), "hosts.json"),
    dial: daemonDialRendezvous,
    log: line => process.stderr.write(`${color.dim}${line}${color.reset}\n`),
    ...envMs("AGENTPROTO_HOST_ENDED_TTL_MS", "endedTtlMs"),
    ...envMs("AGENTPROTO_HOST_ENDED_RETENTION_MS", "endedRetentionMs"),
  })
  // Resume polling joined hosts that survived a restart (bounded, staggered),
  // then mark/delete ended joined hosts on a slow cadence (one in-memory pass).
  void hostRegistry.start().catch(() => undefined)
  setInterval(() => void hostRegistry.sweep().catch(() => undefined), HOST_SWEEP_INTERVAL_MS).unref()

  // ── JOIN TOKEN registry (SANDBOX-VISIBILITY-JOIN) ──
  // Mints long-lived, revocable, reusable credentials for `AGENTPROTO_JOIN`;
  // a box daemon holding one dials in and this daemon adds it to
  // `hostRegistry` automatically — see join-token-registry.ts's module doc
  // for why this needs no protocol changes (two ordinary pair/v2 handshakes
  // back to back). Same `daemonDialRendezvous`/identity/rendezvous wiring as
  // `pairingRegistry` above.
  const joinTokenRegistry: JoinTokenRegistry = createJoinTokenRegistry({
    loadIdentity: () => loadOrCreateIdentity(joinPath(agentprotoHome(), "identity.json")),
    joinTokensPath: joinPath(agentprotoHome(), "join-tokens.json"),
    ...(cfgPairing.rendezvous !== undefined
      ? { defaultRendezvousUrl: cfgPairing.rendezvous }
      : {}),
    dial: daemonDialRendezvous,
    addHost: (offerUrl, name, meta) => hostRegistry.add(offerUrl, name, meta),
    flushHost: fingerprint => hostRegistry.snapshotNow(fingerprint),
    endHost: fingerprint => hostRegistry.markEnded(fingerprint, "goodbye"),
    log: line => process.stderr.write(`${color.dim}${line}${color.reset}\n`),
  })

  // ── idempotent boot ──
  // Empty specs + noop buildAgent. The playground gateway script
  // still has its own setup for spec authoring + Mastra heartbeat.
  //
  // Before binding, preflight `<url>/health`: if a healthy daemon already
  // owns this bind+port, a second `serve` is a redundant launch (a
  // hand-relaunch, a `pnpm dev` spawning one, or a launchd respawn racing the
  // incumbent). We exit 0 cleanly instead of colliding on EADDRINUSE — which,
  // under `KeepAlive`-style supervision, otherwise crash-loops. If the bind
  // still races (two serves launched near-simultaneously, both past the
  // preflight), `bootGatewayIdempotent` re-probes on EADDRINUSE and defers to
  // the winner rather than failing.
  const probeHost =
    opts.bind === "0.0.0.0" || opts.bind === "::" ? "127.0.0.1" : opts.bind
  const healthUrl = `http://${probeHost}:${opts.port}`
  // Smart default (daemon-managed-gateway): an explicit config/profile value
  // always wins; unset defaults ON the first time the operator already
  // configured a named endpoint, an upstream link, or an explicit
  // `llm-endpoint` route — see the resolver's docblock.
  const effectiveLlmEndpoint = await resolveEffectiveLlmEndpointFlag(cfgFeatures.llmEndpoint)
  // The projected native hook must not depend on the PATH of a launchd daemon:
  // run the CLI that serves this daemon, by absolute path.
  setServingCli(servingCliCommand(process.execPath, resolveCliEntry(process.argv[1]) ?? undefined))
  const daemonDiagnostics = {
    daemonEnvStatus: async () => {
      const current = await loadConfig(configPath)
      const { count, names } = countUnneededKeys(process.env)
      return {
        ...compareDaemonEnv({ daemon: resolveServeDaemonConfig(current, values.profile) }, process.env),
        agentEnv: {
          mode: resolveAgentEnvFilterMode(process.env, Date.now(), { persist: false }),
          forced: isAgentEnvFilterForced(process.env),
          count,
          names,
        },
      }
    },
  }
  const bootOutcome = await bootGatewayIdempotent({
    healthUrl,
    probe: probeHealthyDaemon,
    boot: () =>
      createGateway({
        pairingRegistry,
        hostRegistry,
        joinTokens: joinTokenRegistry,
        workspace: opts.workspace,
        ...daemonDiagnostics,
        port: opts.port,
        bind: opts.bind,
        specs: [driverSpec],
        name: "agentproto-serve",
        // Surfaced over MCP and `/health` — what is actually running.
        version: __CLI_VERSION__,
        // Build identity: sha + builtAt were stamped into this bundle at
        // build time; `source` is judged here from where the entry actually
        // lives, because the version string alone cannot distinguish a
        // workspace dist from the published tarball of the same release.
        build: {
          sha: __CLI_BUILD_SHA__,
          builtAt: __CLI_BUILT_AT__,
          ...(__CLI_RELEASE__ ? { release: __CLI_RELEASE__ } : {}),
          source: cliInstallSource(resolveCliEntry(process.argv[1])),
        },
        // BOOT.md is silly for a tunnel daemon — skip it.
        boot: false,
        // Opt-in eager resume-on-boot (§5, PR-4). Resolved from
        // daemon.resumeSessionsOnBoot (profile-overlaid). Off ⇒ the handle
        // method short-circuits and only lazy resume-on-prompt applies.
        resumeSessionsOnBoot: cfgDaemon.resumeSessionsOnBoot === true,
        bootResumePolicy: cfgDaemon.bootResumePolicy,
        // A keepAlive row is exempt from the idle reaper, so without this
        // cutoff a finished one is revived on every restart forever. Stale
        // ones stay lazy-resumable instead (default 30 min; 0 disables).
        bootResumeKeepAliveMaxIdleMinutes: cfgDaemon.bootResumeKeepAliveMaxIdleMinutes,
        // App-service boot re-ensure: OWN knob, default ON — resolved from
        // daemon.resumeServicesOnBoot (only an explicit false disables).
        // Decoupled from resumeSessionsOnBoot (bedrock F-11): installed
        // services should come back regardless of the agent-adapter
        // opt-in's cost concerns.
        resumeServicesOnBoot: cfgDaemon.resumeServicesOnBoot !== false,
        // Opt-in continue-on-boot: after the eager pass, prompt the sessions
        // the last restart cut off mid-turn to continue. Off ⇒ no-op.
        continueInterruptedOnBoot: cfgDaemon.continueInterruptedOnBoot === true,
        // Idle agent-session reaper (PR-6). Resolution order mirrors the config
        // module docblock: AGENTPROTO_IDLE_REAP_AFTER_MS env > config field >
        // off. A positive ms value arms the periodic sweep; anything else keeps
        // it off (0), so idle sessions are never auto-retired unless opted in.
        idleReapAfterMs: resolveIdleReapAfterMs(cfgDaemon.idleReapAfterMs),
        // Shorter idle threshold for SANDBOXED sessions: env > config field >
        // 15 min default (ON, unlike idleReapAfterMs); 0 turns it off.
        sandboxIdleReapAfterMs: resolveSandboxIdleReapAfterMs(cfgDaemon.sandboxIdleReapAfterMs),
        // Crash-detect sweep (crash-detect PR-1). DEFAULT ON: resolution order
        // mirrors idleReapAfterMs's comment above (env > config field), but an
        // unset value here passes `undefined` through so createGateway applies
        // its own sane default rather than reading "unset" as off.
        crashDetectIntervalMs: resolveCrashDetectIntervalMs(cfgDaemon.crashDetectIntervalMs),
        // Restart-sweep tick (restart-scheduler PR-2). OFF by default —
        // resolution order mirrors idleReapAfterMs's comment above (env >
        // config field > off).
        restartSweepIntervalMs: resolveRestartSweepIntervalMs(cfgDaemon.restartSweepIntervalMs),
        // Default `restartPolicy` for box sessions with no explicit policy
        // (`daemon.sandboxGoneRestartDefault`). OFF unless set — an unset /
        // false value leaves every spawn exactly as it is today.
        sandboxGoneRestartDefault: cfgDaemon.sandboxGoneRestartDefault === true,
        // Turn-liveness watchdog (turn-liveness-watchdog chantier). DEFAULT
        // ON: resolution order mirrors crashDetectIntervalMs's comment above
        // — an unset value here passes `undefined` through so createGateway
        // applies its own sane default rather than reading "unset" as off.
        turnStallAfterMs: resolveTurnStallAfterMs(cfgDaemon.turnStallAfterMs),
        // Deferred/lazy MCP tool loading (harness-parity item 3). Read ONCE
        // at boot from `defaults.mcp.deferredTools` — this is the gateway-
        // wide default a connection with no per-mount `?deferred=` override
        // and no per-spawn/role override falls through to. Default OFF
        // (undefined ⇒ `createGateway` never wraps `withDeferredTools` —
        // today's fully-eager behaviour, unchanged for existing clients).
        deferredTools: resolveDeferredToolsGatewayOption(cfg.defaults?.mcp?.deferredTools),
        // Gateway-wide MCP surface profile (`defaults.mcp.profile`, see
        // tool-profiles.ts). Absent ⇒ full, so existing daemons are unchanged.
        // A per-mount `?profile=` on /mcp wins over this boot-time default.
        mcpProfile: cfg.defaults?.mcp?.profile,
        llmEndpoint: effectiveLlmEndpoint,
        // Opt-in, no smart-default (unlike `llmEndpoint` above) — exposing
        // this daemon's local inference to a paired host-scoped controller
        // is a deliberate operator decision (`agentproto devices
        // share-inference on`), never inferred from existing config.
        deviceInferenceShare: cfgFeatures.deviceInferenceShare === true,
        // Same opt-in shape as deviceInferenceShare above (DEVICES-PLAN
        // PR-D) — `agentproto devices allow-spawn on` is the deliberate
        // operator decision that lets a paired HOST-scoped controller spawn
        // agent sessions on THIS daemon.
        deviceSpawnAllow,
        hostGrantsEnabled,
        ...(hostGrantPolicy ? { readLocalHostGrantStatus: hostGrantPolicy.status } : {}),
        resolveAgentAdapter,
        // Injected port behind `agent_start.worktree` + the `worktrees.isolation`
        // policy: runs `worktree.provision` over @agentproto/worktree, a dep the
        // runtime deliberately doesn't take (so it's wired here, at the daemon's
        // composition root).
        provisionWorktree: makeWorktreeProvisioner(),
        // Injected port behind `worktree_status` + `GET /worktrees`: runs the
        // `listWorktreeStatuses` join over @agentproto/worktree, same dep
        // reasoning as above.
        listWorktreeStatuses: makeWorktreeStatusLister(),
        // Injected port behind `worktree_gc` + `POST /worktrees/gc`: runs the
        // `planGc` / `applyGc` engine over @agentproto/worktree (defaults to a
        // dry run), same dep reasoning as above.
        runWorktreeGc: makeWorktreeGcRunner(),
        // Injected ports behind `branch_gc` / `branch_gc_verdict` (+ `POST
        // /branches/gc[/verdict]`): the branch-gc engine over
        // @agentproto/worktree (defaults to a dry run), same dep reasoning.
        runBranchGc: makeBranchGcRunner(),
        // Injected port behind `sandbox_checkpoint_gc`: the sandbox
        // checkpoint-gc engine over @agentproto/worktree (dry run by default,
        // re-classifies before each delete on apply).
        runSandboxCheckpointGcSweep: makeSandboxCheckpointGcRunner(),
        recordBranchGcVerdict: makeBranchGcVerdictRecorder(),
        readBranchGcVerdict: makeBranchGcVerdictReader(),
        // Injected port behind `branch_gc_restore`: re-creates refs from a restore log.
        restoreBranchGc: makeBranchGcRestorer(),
        // Injected port behind `POST /branches/gc/approve` (`agentproto branch
        // gc approve`): copies a stored verdict and adds the operator block.
        approveBranchGcVerdict: makeBranchGcOperatorApprover(),
        // Injected port behind `sessions.ts`'s exit-time worktree auto-reclaim
        // (`SessionDescriptor.worktreeAutoProvisioned`): a policy-provisioned
        // (implicit) session's own worktree is reclaimed the moment it exits,
        // if — and only if — it classifies clean/idle/merged-or-fresh. Same
        // dep reasoning as above; a worktree the caller explicitly requested
        // is never routed through this port at all.
        runWorktreeAutoReclaim: makeWorktreeAutoReclaimer(),
        // Native-TUI terminals (`claude`, `codex`, `opencode`, `hermes` in a
        // PTY) have no ACP stream: read each harness's own usage journal by
        // the linked conversation id so they carry model/tokens/cost too.
        terminalUsageReaders: createTerminalUsageReaders({
          "claude-code": (sid, ctx) => readClaudeCodeUsage(sid, ctx),
          opencode: (sid, ctx) => readOpenCodeUsage(sid, ctx),
          hermes: (sid, ctx) => readHermesUsage(sid, ctx),
        }),
        // Injected port behind `sessions.ts`'s exit-time sandbox checkpoint
        // gc (`SandboxCheckpointReclaimer`): a terminal sandboxed session
        // whose `agentproto-checkpoint/<branch>` ref is provably superseded
        // (PR merged/closed, or the snapshot's content already in base or
        // the work branch) has that ref deleted from the workspace remote.
        // Same dep reasoning as above; dry-run and table output stay in the
        // `sandbox checkpoint-gc` CLI command.
        runSandboxCheckpointGc: makeSandboxCheckpointReclaimer(),
        // Injected port behind the daemon PR-provenance reconciler: resolves the
        // open PR for a session's branch (branch→PR over @agentproto/worktree),
        // so an executor's PR gets the provenance footer even though it opened it
        // through its own shell, not command_execute.
        resolveOpenPr: makeOpenPrResolver(),
        // Injected port behind the Activity projector's PR settlement pass:
        // resolves a PR url's forge state (gh-backed, same dep reasoning as
        // above), so a pending-on-forge `pr` activity settles to done/cancelled
        // once the PR is merged/closed.
        resolvePrState: makePrStateResolver(),
        readPrText: makePrTextReader(),
        // Discovery for UIs / operators — `GET /adapters` + `adapter_list`
        // MCP tool. Starts from the bundled catalog so known adapters always
        // appear (with status "supported") even when not yet installed, and
        // appends the generic ACP agents (curated ACP_CATALOG + a user's
        // config.acpAgents) so a zero-code ACP CLI is discoverable too.
        listAgentAdapters: () => discovery.adapters(),
        // Harness capability-discovery — the `harness_capabilities` MCP tool.
        // What each installed adapter can actually DO on this host (creds
        // present, reachable providers, model-discovery mechanism, endpoint
        // compat, model/posture application), complementing the static
        // manifest fields `listAgentAdapters` surfaces.
        listHarnessCapabilities: (opts) => discovery.capabilities(opts),
        // Mutation companion to `listAgentAdapters` — `POST /adapters/:slug/
        // install` + the `adapter_install` MCP tool. Drives npm-global for
        // acp-catalog CLIs and the manifest install[] pipeline for first-party
        // adapters (see install-driver.ts). Lets the VS Code Harnesses panel
        // install a not-yet-ready harness inline.
        installAgentAdapter: async (slug: string) => {
          try { return await installAdapter(slug) } finally { discovery.invalidate() }
        },
        // Read-only catalog/vendor endpoint (SPEC §5) — `GET /catalog/models`
        // + `catalog_models` MCP tool. Joins the same installed-adapter
        // listing `listAgentAdapters` uses with the real named-profile store.
        listCatalogModels: query => discovery.models(query),
        resolveBrowserAdapter,
        listBrowserAdapters,
        ...(spawnPty ? { spawnPty } : {}),
        ...(opts.allowedOrigins
          ? { allowedOrigins: opts.allowedOrigins }
          : {}),
        ...(opts.strictOrigins ? { strictOrigins: true } : {}),
        ...(opts.frameAncestors ? { frameAncestors: opts.frameAncestors } : {}),
        ...(opts.mcpAppSandbox ? { mcpAppSandbox: opts.mcpAppSandbox } : {}),
        ...(opts.authToken
          ? { auth: { mode: "bearer" as const, token: opts.authToken } }
          : {}),
      }),
  })
  if (bootOutcome.kind === "peer-up") {
    process.stdout.write(
      `agentproto serve: a healthy daemon already owns ${bootOutcome.url} — nothing to do\n`,
    )
    return 0
  }
  if (bootOutcome.kind === "failed") {
    process.stderr.write(
      `agentproto serve: gateway boot failed — ${bootOutcome.message}\n`,
    )
    return 1
  }
  gateway = bootOutcome.gateway

  // Now that this process actually owns the port, record its identity for the
  // next start's reap. Written AFTER the idempotent boot so a redundant
  // `serve` that defers to an incumbent never overwrites the live daemon's
  // record (that would lose the group a later crash needs reaped).
  writeDaemonProcessRecord(
    agentprotoHome(),
    opts.port,
    { pid: process.pid, pgid: resolveProcessGroupId(process.pid) },
    { log: line => process.stderr.write(`${color.dim}${line}${color.reset}\n`) },
  )

  // The capability set this daemon announces in its tunnel hello: the MCP
  // doctypes it serves PLUS the agent adapters installed on this machine.
  // The adapters are what differentiate one daemon from another (every daemon
  // registers the same base doctypes), so a multi-daemon host routes on them.
  // Computed once at boot — the adapter walk is cheap but not worth per-reconnect.
  const installedAdapterSlugs = await discovery.adapters()
    // ACP entries alone carry `source`; preserve native-only announcements.
    .then(list => list.filter(a => a.status !== "supported" && !a.source).map(a => a.slug))
    .catch(() => [] as string[])
  const announcedTools = [
    ...new Set([...gateway.registered, ...installedAdapterSlugs]),
  ]

  printBootBanner({
    url: gateway.url,
    bind: opts.bind,
    workspace: gateway.workspace,
    ptyStatus,
    allowedOrigins: opts.allowedOrigins,
    strictOrigins: opts.strictOrigins === true,
    connect: opts.connect,
    authGated: opts.authToken != null,
    sessionTokens: resolveSessionTokenMode(cfg.defaults?.identity?.sessionTokens),
    e2e: opts.e2e === true,
  })

  // ── stale runtime.json sweep ──
  // Other workspaces may carry leftover runtime.json files from
  // previous daemon processes that didn't shut down gracefully
  // (kill -9, crash, reboot). Their tokens are stale; the CLI's
  // discovery layer would otherwise pick them up and send wrong
  // tokens to THIS daemon, producing a confusing 401. Clean them
  // here at boot so the user doesn't have to.
  try {
    const wsConfig = await loadWorkspacesConfig()
    const paths = wsConfig.workspaces.map(w => w.path)
    const cleaned = await sweepStaleRuntimeMetas(paths, opts.workspace)
    if (cleaned.length > 0) {
      process.stderr.write(
        `${color.dim}cleaned ${cleaned.length} stale runtime.json file(s) (dead PID)${color.reset}\n`,
      )
    }
  } catch {
    // workspaces.json may not exist yet — no cleanup needed.
  }
  // Same sweep for the central daemon registry — a SIGKILLed daemon
  // leaves a dead-PID `<port>.json` there too, which discovery would
  // otherwise trust. Independent of workspaces.json, so it runs even
  // when no workspaces are registered.
  try {
    const cleaned = await sweepStaleDaemonRegistry(opts.port)
    if (cleaned.length > 0) {
      process.stderr.write(
        `${color.dim}cleaned ${cleaned.length} stale daemon registry entr${cleaned.length === 1 ? "y" : "ies"} (dead PID)${color.reset}\n`,
      )
    }
  } catch {
    // best-effort
  }

  // ── eager resume-on-boot (opt-in, §5 / PR-4) ──
  // Runs AFTER the stale sweeps — and, because createGateway already returned,
  // AFTER the supervisor was re-armed (§5 "Event ordering"): the pass emits
  // `session:resumed`, never a second `session:exited`, so a re-armed
  // lone-session policy survives the restart. Gated on the daemon actually
  // serving each row's workspace (§5 cross-process bullet): two daemons on
  // different ports share the `~/.agentproto/workspaces/*` buckets, so each
  // must leave rows in a bucket ANOTHER live daemon serves — else both would
  // race the same sessions. A bucket no live peer serves is ours (see
  // `makeIsServed`). No-op
  // (enabled:false) unless daemon.resumeSessionsOnBoot is set. Best-effort:
  // a failure here must never gate the daemon being up.
  let bootBuckets:
    | {
        registeredSlugs: ReadonlySet<string>
        servedBucket: string
        otherLiveBuckets: ReadonlySet<string> | undefined
      }
    | undefined
  try {
    const wsConfig = await loadWorkspacesConfig()
    const registeredSlugs = new Set(wsConfig.workspaces.map(w => w.slug))
    const servedSlug = findWorkspaceByPath(wsConfig, opts.workspace)?.slug
    // The same slug rule the `bucketOf` mapper below applies to OTHER
    // daemons' registry workspaces: a workspace missing from `wsConfig`
    // maps to the identical bucket on both sides (`resolveBucketSlug`
    // resolves an unregistered slug to `default`), so a row that another
    // live daemon serves in the same bucket pool is consistently counted
    // as served here too — never rescued from a daemon that is alive.
    const servedBucket = resolveBucketSlug(servedSlug, registeredSlugs)
    // Sandbox sessions the previous daemon DETACHED from (box + agent kept
    // running) re-attach FIRST, to the same session ids — before the passes
    // below can mistake those rows for dead ghosts. Always on: it only acts on
    // rows that were detached.
    // A detached row whose bucket NO other live daemon serves is ours to
    // re-attach: its box keeps running and nothing else will ever claim it
    // (sessions spawned into a workspace this daemon was not booted for —
    // e.g. `agent_start({workspace})` — otherwise stay `daemon-restart`
    // ghosts forever). Only a bucket served by another live daemon is left.
    const otherLiveBuckets = await bucketsServedByOtherLiveDaemons(opts.port, workspacePath =>
      resolveBucketSlug(findWorkspaceByPath(wsConfig, workspacePath)?.slug, registeredSlugs),
    )
    const reattached = await gateway.reattachSandboxSessionsOnBoot({
      isServed: makeIsServed({ registeredSlugs, servedBucket, otherLiveBuckets }),
    })
    if (reattached.candidates > 0) {
      const notes = [
        reattached.gone > 0 ? `${reattached.gone} sandbox gone` : "",
        reattached.ended > 0 ? `${reattached.ended} already ended` : "",
        reattached.failed > 0 ? `${reattached.failed} unreachable` : "",
      ].filter(Boolean)
      process.stderr.write(
        `${color.dim}re-attached ${reattached.reattached}/${reattached.candidates} sandbox session(s)` +
          `${notes.length > 0 ? ` (${notes.join(", ")})` : ""}` +
          `${color.reset}\n`,
      )
    }
    if (reattached.unserved > 0) {
      // Rows in a bucket this daemon does not serve belong to the daemon that
      // does — they are left untouched (not resolved as pending forever).
      process.stderr.write(
        `${color.dim}${reattached.unserved} detached row(s) belong to other workspaces (not served by this daemon)${color.reset}\n`,
      )
    }
    bootBuckets = { registeredSlugs, servedBucket, otherLiveBuckets }
  } catch (err) {
    process.stderr.write(
      `${color.dim}eager resume-on-boot skipped — ${
        err instanceof Error ? err.message : String(err)
      }${color.reset}\n`,
    )
  }

  // Reaction receipt crash recovery: runs even when the config load above
  // failed (see serve-boot-reactions.ts).
  await reconcileReactionsAtBoot(gateway, bootBuckets, line =>
    process.stderr.write(`${color.dim}${line}${color.reset}\n`),
  )

  if (bootBuckets !== undefined) try {
    // Same cross-process gate as the re-attach pass: the served bucket, or a
    // bucket no other live daemon serves (a stranded app bucket belongs to us).
    const isServed = makeIsServed(bootBuckets)
    const eager = await gateway.resumeSessionsOnBoot({ isServed })
    if (eager.enabled && eager.candidates > 0) {
      process.stderr.write(
        `${color.dim}eager-resumed ${eager.resumed}/${eager.candidates} session(s)` +
          `${eager.failed > 0 ? ` (${eager.failed} failed)` : ""}` +
          `${color.reset}\n`,
      )
    }
    // Continue-on-boot (opt-in, daemon.continueInterruptedOnBoot). Strictly
    // AFTER the eager pass above, so a row whose eager resume failed carries
    // its failed attempt and is skipped instead of lazily retried — and, like
    // it, after the supervisor was re-armed, so a re-armed policy sees the
    // continue turn end. Same cross-process gate as the eager pass above.
    const cont = await gateway.continueInterruptedOnBoot({ isServed })
    if (cont.enabled && cont.eligible > 0) {
      process.stderr.write(
        `${color.dim}continued ${cont.sent}/${cont.eligible} interrupted session(s)` +
          `${cont.failed > 0 ? ` (${cont.failed} failed)` : ""}` +
          `${color.reset}\n`,
      )
    }
    // App-service boot re-ensure (Orchestrator phase 1b item 2). Strictly AFTER
    // the resume passes above: it force-replaces every app-service owner, so
    // it must not race them for an owner session id. `ensureServices` otherwise
    // runs only on the install path, leaving a service whose owner died with
    // the previous daemon down until the next reinstall. Gated by its OWN
    // knob (`daemon.resumeServicesOnBoot`), default ON — decoupled from the
    // resume passes' gate (bedrock F-11) — enforced in the gateway method.
    // Best-effort.
    const services = await gateway.reensureAppServicesOnBoot()
    if (services.enabled && services.apps > 0) {
      process.stderr.write(
        `${color.dim}re-ensured ${services.spawned} app service owner(s) across ${services.apps} app(s)` +
          `${services.errors.length > 0 ? ` (${services.errors.length} failed)` : ""}` +
          `${color.reset}\n`,
      )
    }
  } catch (err) {
    process.stderr.write(
      `${color.dim}eager resume-on-boot skipped — ${
        err instanceof Error ? err.message : String(err)
      }${color.reset}\n`,
    )
  }

  // ── per-session index backfill ──
  // Create the compact `index.json` sidecar for every session dir that lacks
  // one, so `agentproto sessions find`/`recap` answer instantly (and without a
  // running daemon) even for sessions that predate the sidecar. Async and
  // batched (it yields to the event loop between batches) and NOT awaited:
  // a store with thousands of session dirs must never delay the daemon
  // being up. Best-effort — a failure only logs.
  void gateway
    .backfillSessionIndexes()
    .then(backfilled => {
      if (backfilled.created > 0) {
        process.stderr.write(
          `${color.dim}indexed ${backfilled.created} session(s)` +
            `${color.reset}\n`,
        )
      }
    })
    .catch(err => {
      process.stderr.write(
        `${color.dim}session index backfill skipped — ${
          err instanceof Error ? err.message : String(err)
        }${color.reset}\n`,
      )
    })

  // ── sandbox ledger reconcile ──
  // The ledger (~/.agentproto/sandboxes.json) can drift from what a
  // provider actually still has running — a failed teardown, a daemon that
  // crashed mid-close, a provider-side idle-reap the daemon never heard
  // about. Probing every row still claiming to be booted/connected/paused
  // catches that drift at boot, same primitive `agentproto sandbox list`
  // and `GET /sandboxes/:id/alive` already use per-row. Read-only against
  // the provider and never tears a box down — a row it confirms gone is
  // only ever marked "gone" in the ledger. Best-effort: a broken provider
  // credential must never gate the daemon being up.
  try {
    const reconciled = await reconcileSandboxLedger({
      resolveProvider: makeSandboxResolver(makeSandboxCredsStore()),
    })
    if (reconciled.checked > 0) {
      process.stderr.write(
        `${color.dim}sandbox ledger reconciled: ${reconciled.checked} checked, ` +
          `${reconciled.gone} gone, ${reconciled.alive} alive` +
          `${reconciled.unknown > 0 ? `, ${reconciled.unknown} unknown` : ""}` +
          `${color.reset}\n`,
      )
    }
  } catch (err) {
    process.stderr.write(
      `${color.dim}sandbox ledger reconcile skipped — ${
        err instanceof Error ? err.message : String(err)
      }${color.reset}\n`,
    )
  }

  // ── pairing autoconnect ──
  // Open standing rendezvous connections for every persisted pairing so a
  // paired client can reconnect anytime (same pattern as tunnel.autoconnect).
  // Non-blocking + best-effort — a broker being down must never gate boot.
  if (cfgPairing.autoconnect !== false) {
    void pairingRegistry.startAutoconnect().catch(err =>
      process.stderr.write(
        `agentproto serve: pairing autoconnect failed — ${
          err instanceof Error ? err.message : String(err)
        }\n`,
      ),
    )
    void joinTokenRegistry.startAutoconnect().catch(err =>
      process.stderr.write(
        `agentproto serve: join-token autoconnect failed — ${
          err instanceof Error ? err.message : String(err)
        }\n`,
      ),
    )
  }

  // ── AGENTPROTO_JOIN (SANDBOX-VISIBILITY-JOIN, box side) ──
  // A box daemon (e.g. a CI reviewer sandbox) started with this env var set
  // auto-registers as a host on whichever daemon minted the token — no offer
  // URL to relay by hand. Best-effort + non-blocking: a bad/expired/revoked
  // token, or a broker being down, must never gate boot; failures just log.
  const agentprotoJoin = process.env.AGENTPROTO_JOIN
  let joinHandle: JoinHandle | undefined
  if (agentprotoJoin) {
    void joinAsBox(agentprotoJoin, pairingRegistry)
      .then(handle => {
        joinHandle = handle
      })
      .catch(err =>
        process.stderr.write(
          `agentproto serve: AGENTPROTO_JOIN failed — ${
            err instanceof Error ? err.message : String(err)
          }\n`,
        ),
      )
  }

  // ── shutdown wiring (covers both local-only and tunnel modes) ──
  const aborter = new AbortController()
  const bootedAt = Date.now()
  let shuttingDown = false
  const shutdown = async (reason: NodeJS.Signals | "disk lost", exitCode = 0): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    process.stderr.write(
      `\n${color.dim}── shutting down (${reason}) · v${__CLI_VERSION__} · up ${formatDuration(Date.now() - bootedAt)} ──${color.reset}\n`,
    )
    // Tell the daemon we joined that we're leaving, so it captures our final
    // session output while we can still answer (bounded — never blocks exit).
    if (joinHandle) {
      await Promise.race([
        joinHandle.goodbye().catch(() => undefined),
        new Promise<void>(resolve => setTimeout(resolve, JOIN_GOODBYE_TOTAL_MS).unref?.()),
      ])
    }
    aborter.abort()
    await gateway.stop().catch(() => undefined)
    // Delete our own runtime.json so the next CLI invocation doesn't
    // discover it as a "live daemon". Best-effort — the next boot
    // would clean it up anyway via the sweep above.
    await unlinkRuntimeMeta(opts.workspace, opts.port).catch(() => undefined)
    unlinkDaemonProcessRecord(agentprotoHome(), opts.port)
    process.exit(exitCode)
  }
  process.once("SIGINT", () => void shutdown("SIGINT"))
  process.once("SIGTERM", () => void shutdown("SIGTERM"))
  // Terminal-window close / SSH-disconnect / logout → SIGHUP. Without
  // a handler, Node default-terminates the process which bypasses our
  // gateway.stop() — sessions.json then never gets the final flush.
  // Registry's `process.on("exit")` belt-and-suspenders catches it
  // too, but firing the same logical path here gives a clean shutdown
  // banner + tunnel teardown.
  process.once("SIGHUP", () => void shutdown("SIGHUP"))
  const servingEntry = resolveCliEntry(process.argv[1])
  startDiskLossWatch({
    files: [
      process.execPath,
      ...(servingEntry ? [servingEntry] : []),
      // The workspace can sit on another disk than the code.
      joinPath(opts.workspace, ".agentproto", "runtime.json"),
    ],
    onLost: () => void shutdown("disk lost", DISK_LOST_EXIT_CODE),
  })

  // ── interactive mode: chain into the watch TUI as a child ─────
  // Spawn `agentproto sessions --watch` in the same terminal,
  // inheriting stdio. When the child exits (q / Ctrl-C in the TUI),
  // we treat it as a shutdown request for the daemon too — running
  // the TUI WITHOUT a daemon underneath would just show "no
  // sessions" forever, which isn't what `serve --interactive`
  // promised. The user can still detach with Ctrl-] then q
  // (PTY-attach detach chord) to leave the TUI but keep the daemon
  // running — but a Ctrl-C / q in the watch view tears the lot.
  if (values.interactive) {
    process.stderr.write(
      `${color.dim}entering interactive monitor — q in the TUI to quit (daemon + TUI both).${color.reset}\n`,
    )
    // Use process.argv[0] (this node) + process.argv[1] (this script)
    // for the child so we don't depend on $PATH finding the right
    // shim. argv carries `sessions --watch` plus an env override so
    // the child discovers THIS daemon's URL + token directly without
    // re-walking workspaces.json.
    const childArgv = [process.argv[1] ?? "", "sessions", "--watch"]
    const child = childProc.spawn(process.execPath, childArgv, {
      stdio: "inherit",
      env: {
        ...process.env,
        AGENTPROTO_DAEMON_URL: gateway.url,
        // `gateway.token` is the per-boot daemon bearer (different
        // from `token`, which was the tunnel JWT). Without this, the
        // child's restart/kill calls would 401 against its own
        // parent — exactly the bug that closed --interactive after
        // any failed action.
        AGENTPROTO_DAEMON_TOKEN: gateway.token,
      },
    })
    await new Promise<void>(resolve => {
      child.once("exit", () => resolve())
      aborter.signal.addEventListener("abort", () => {
        try {
          child.kill("SIGTERM")
        } catch {
          /* ignore */
        }
      })
    })
    // TUI quit → tear daemon down. If the SIGINT handler already
    // started a shutdown (parent + child both saw Ctrl-C from the
    // same process group), skip — the handler will finish on its
    // own. Otherwise drive the shutdown ourselves. The
    // `shuttingDown` flag in the outer scope is the source of truth.
    if (!shuttingDown) {
      aborter.abort()
      await gateway.stop().catch(() => undefined)
      await unlinkRuntimeMeta(opts.workspace, opts.port).catch(() => undefined)
      unlinkDaemonProcessRecord(agentprotoHome(), opts.port)
    }
    return 0
  }

  // ── local-only mode: nothing else to do ──
  if (!opts.connect) {
    // Banner already covered the "local-only" state. Just park.
    process.stderr.write(
      `${color.dim}Press Ctrl-C to stop.${color.reset}\n`,
    )
    await new Promise<void>(resolve => {
      aborter.signal.addEventListener("abort", () => resolve())
    })
    return 0
  }

  process.stderr.write(
    `${color.dim}tunnel · connecting to ${opts.connect} as '${opts.label}'…${color.reset}\n`,
  )

  let backoffMs = opts.reconnectMinMs ?? 1_000
  const backoffMax = opts.reconnectMaxMs ?? 30_000
  // Shared flag — flipped by the `reconnect_soon` handler inside
  // runOneTunnel to skip the 2s post-clean-close pause. Lets a host
  // doing a graceful preStop drain finish its rollover in ~2s instead
  // of the daemon's normal ~30s backoff (or even the 2s settle).
  const reconnectState = { immediate: false }
  // Rate-limit tunnel-error logging. A dead host (wrong URL, revoked token,
  // permanently-down peer) reconnects on backoff forever; logging every
  // attempt buried daemon.log (this line alone spun 1344× in one log). Log
  // the first failure at once, then at most one line per window with the
  // suppressed count; a successful connect resets it. Backoff is unchanged.
  const tunnelLogGate = createReconnectLogGate()
  const TUNNEL_LOG_KEY = "tunnel"
  while (!aborter.signal.aborted) {
    try {
      await runOneTunnel(
        opts,
        gateway,
        announcedTools,
        spawnPty,
        aborter.signal,
        reconnectState
      )
      backoffMs = opts.reconnectMinMs ?? 1_000 // success resets backoff
      tunnelLogGate.onSuccess(TUNNEL_LOG_KEY)
      if (reconnectState.immediate) {
        reconnectState.immediate = false
        // Host signaled graceful drain — skip the settle pause and
        // reconnect right away (the new replica is already listening).
        continue
      }
      // Brief pause before reconnecting even on a clean close. This prevents
      // an infinite reconnect fight when two daemon processes are running with
      // the same token — each close-then-reconnect gets a minimum delay rather
      // than spinning at CPU speed.
      await sleep(2_000, aborter.signal)
    } catch (err) {
      if (aborter.signal.aborted) break
      const msg = err instanceof Error ? err.message : String(err)
      const line = tunnelLogGate.onFailure(
        TUNNEL_LOG_KEY,
        `agentproto serve: tunnel error: ${msg}\n  reconnecting in ${backoffMs}ms…`,
      )
      if (line) process.stderr.write(`${line}\n`)
      await sleep(backoffMs, aborter.signal)
      backoffMs = Math.min(backoffMs * 2, backoffMax)
    }
  }

  return 0
}

/**
 * One end-to-end tunnel attempt. Resolves when the socket closes
 * cleanly (host hung up); rejects on connection error or unexpected
 * close. The reconnect loop catches both and retries.
 */
async function runOneTunnel(
  opts: ServeOpts,
  gateway: GatewayHandle,
  announcedTools: readonly string[],
  spawnPty: PtyFactory | null,
  signal: AbortSignal,
  reconnectState: { immediate: boolean }
): Promise<void> {
  if (!opts.connect) throw new Error("runOneTunnel: --connect not set")
  const headers: Record<string, string> = {
    "user-agent": `agentproto/${__CLI_VERSION__}`,
  }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`

  const ws = new WebSocket(opts.connect, { headers })
  // Aborting a CONNECTING socket makes `ws` emit an async 'error' after the dial
  // listeners are gone; unhandled it crashes the daemon.
  ws.on("error", () => {})

  // Wait for OPEN (or fail).
  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      ws.off("error", onError)
      resolve()
    }
    const onError = (err: Error) => {
      ws.off("open", onOpen)
      reject(err)
    }
    ws.once("open", onOpen)
    ws.once("error", onError)
    if (signal.aborted) {
      ws.terminate()
      reject(new Error("Aborted before WS opened."))
    }
    signal.addEventListener("abort", () => {
      if (ws.readyState === WebSocket.CONNECTING) ws.terminate()
      else ws.close()
      reject(new Error("Aborted while WS connecting."))
    })
  })

  process.stderr.write(`agentproto serve: tunnel up.\n`)

  const rawSink: FrameSink = wrapWebSocket(ws)

  // ── opt-in E2E upgrade (tunnel-e2e/v1) ──
  // Before any tunnel/v1 traffic, run a token-authenticated ephemeral handshake
  // over the raw sink and wrap it in the AEAD box, so even the trusted host
  // loses plaintext visibility. Fully backward-compatible:
  //   - host doesn't advertise e2e (old host) → `connectSinkE2E` times out and
  //     returns null → we keep the raw sink and behave exactly as today.
  //   - wrong token / tampered handshake → `connectSinkE2E` throws (fail closed);
  //     it bubbles to the reconnect loop, never downgrading to plaintext.
  // With `tunnel.e2e` unset, this block is skipped entirely — byte-identical.
  let sink: FrameSink = rawSink
  let e2eActive = false
  if (opts.e2e && opts.token) {
    const started = await startTunnelHandshake(opts.token)
    const wrapped = await connectSinkE2E(
      rawSink,
      encodeTunnelMessage(started.offer),
      async reply => {
        const session = await started.complete(decodeTunnelAccept(reply))
        return { sendKey: session.sendKey, recvKey: session.recvKey }
      },
    )
    if (wrapped) {
      sink = wrapped
      e2eActive = true
      process.stderr.write(
        `agentproto serve: tunnel · e2e ↑ encrypted (token-authenticated).\n`,
      )
    } else {
      process.stderr.write(
        `agentproto serve: tunnel · host did not negotiate e2e — continuing plaintext.\n`,
      )
    }
  }

  // Keep-alive: Cloud Run (and most reverse-proxies) close idle WebSocket
  // connections after ~5 minutes. Send a ping every 30s so the connection
  // stays alive between infrequent agent calls.
  const keepaliveInterval = setInterval(() => {
    try {
      sink.send({ t: "ping", nonce: randomUUID() })
    } catch {
      // sink already closing — the onClose handler below will clear us
    }
  }, 30_000)

  const server = createTunnelServer({
    sink,
    // The daemon-side serving config (HTTP/WS forwarding to the local gateway,
    // spawn authorize, PTY, sessions-registry adoption) is shared verbatim with
    // the E2E pairing serve path — see util/tunnel-serve.ts. `serve --connect`
    // trusts its bearer-authenticated host, so it injects no token (unlike a
    // pairing) and labels adopted spawns "tunnel:".
    ...buildDaemonTunnelServerOptions({
      gateway,
      label: opts.label,
      spawnPty,
      announcedTools,
      childLabelPrefix: "tunnel",
    }),
    // Advertise the encrypted channel in the (now in-box) hello so the host can
    // confirm/display it. Purely informational — the encryption is already live.
    ...(e2eActive ? { e2e: true, e2ePadding: true } : {}),
    // Graceful drain hook — connect-only. Flip the outer loop's "reconnect
    // immediately" flag and close the WS so the supervisor reconnects without
    // backoff. Host follows up with close(1012) ~2s later as a hard backstop.
    onReconnectSoon: ({ reasonMs }) => {
      process.stderr.write(
        `agentproto serve: host signaled drain (reasonMs=${reasonMs ?? "?"}) — reconnecting immediately\n`
      )
      reconnectState.immediate = true
      try {
        ws.close(1000, "host_drain")
      } catch {
        /* socket already closing */
      }
    },
  })

  // Block until the sink closes (peer disconnect or our shutdown).
  await new Promise<void>(resolve => {
    const offClose = sink.onClose(() => {
      clearInterval(keepaliveInterval)
      offClose()
      resolve()
    })
    if (signal.aborted) {
      clearInterval(keepaliveInterval)
      server.close().finally(() => resolve())
    }
    signal.addEventListener("abort", () => {
      clearInterval(keepaliveInterval)
      server.close().finally(() => resolve())
    })
  })

  process.stderr.write(`agentproto serve: tunnel closed.\n`)
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    signal.addEventListener("abort", () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/**
 * The boot passes' cross-process gate. A row is served by THIS daemon when its
 * workspace bucket is the served one OR when no OTHER live daemon serves that
 * bucket. `otherLiveBuckets` comes from `bucketsServedByOtherLiveDaemons`, so a
 * bucket a live peer serves is left untouched while a stranded app bucket
 * (nobody else will ever claim it) is ours.
 *
 * The same `findWorkspaceByPath → resolveBucketSlug` rule must produce both
 * `servedBucket` and the mapper handed to `bucketsServedByOtherLiveDaemons`,
 * otherwise a row could be "rescued" from a daemon that actually serves it.
 */
export function makeIsServed(opts: {
  registeredSlugs: ReadonlySet<string>
  servedBucket: string
  otherLiveBuckets: ReadonlySet<string> | undefined
}): (desc: { workspaceSlug?: string }) => boolean {
  return desc => {
    const bucket = resolveBucketSlug(desc.workspaceSlug, opts.registeredSlugs)
    return bucket === opts.servedBucket || !opts.otherLiveBuckets?.has(bucket)
  }
}

/**
 * Probe a candidate daemon's `/health`. Returns true iff a 2xx answers within a
 * short timeout — i.e. a healthy daemon already owns this bind+port, so a fresh
 * `serve` would only collide with it. Connection-refused / timeout / non-2xx
 * all read as "no live incumbent", so the caller proceeds to bind.
 */
export async function probeHealthyDaemon(healthUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${healthUrl}/health`, {
      signal: AbortSignal.timeout(800),
    })
    return res.ok
  } catch {
    return false
  }
}

/** Discriminated outcome of {@link bootGatewayIdempotent}. */
export type BootOutcome =
  | { kind: "booted"; gateway: GatewayHandle }
  | { kind: "peer-up"; url: string }
  | { kind: "failed"; message: string }

/**
 * Boot the gateway idempotently against a possibly-already-running peer.
 *
 * 1. Preflight `probe(healthUrl)`: a healthy incumbent means this launch is
 *    redundant (a hand-relaunch, a launchd respawn racing the incumbent) →
 *    `peer-up`, no bind attempted.
 * 2. Otherwise `boot()`. On success → `booted`.
 * 3. If `boot()` fails with `EADDRINUSE`, a serve raced us onto the port
 *    between our preflight and our listen. Re-probe: a healthy winner →
 *    `peer-up` (defer to it, exit 0); anything else → `failed` (exit 1).
 * 4. Any non-`EADDRINUSE` boot failure → `failed`.
 *
 * The `probe`/`boot` seams keep this unit testable without a real socket.
 */
export async function bootGatewayIdempotent(opts: {
  healthUrl: string
  probe: (healthUrl: string) => Promise<boolean>
  boot: () => Promise<GatewayHandle>
}): Promise<BootOutcome> {
  if (await opts.probe(opts.healthUrl)) {
    return { kind: "peer-up", url: opts.healthUrl }
  }
  try {
    const gateway = await opts.boot()
    return { kind: "booted", gateway }
  } catch (err) {
    if (isAddrInUse(err) && (await opts.probe(opts.healthUrl))) {
      return { kind: "peer-up", url: opts.healthUrl }
    }
    return {
      kind: "failed",
      message: err instanceof Error ? err.message : String(err),
    }
  }
}

/** True for a Node bind error whose `code` is `EADDRINUSE`. */
function isAddrInUse(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "EADDRINUSE"
  )
}

// Env-over-config interval resolvers: see ./serve/env-resolvers.ts.
import {
  envMs,
  resolveCrashDetectIntervalMs,
  resolveIdleReapAfterMs,
  resolveRestartSweepIntervalMs,
  resolveSandboxIdleReapAfterMs,
  resolveTurnStallAfterMs,
} from "./serve/env-resolvers.js"
// AGENTPROTO_JOIN wiring + rendezvous dialer: see ./serve/join.ts.
import {
  daemonDialRendezvous,
  HOST_SWEEP_INTERVAL_MS,
  JOIN_GOODBYE_TOTAL_MS,
  joinAsBox,
  type JoinHandle,
} from "./serve/join.js"

/** `3h12m`, `47m`, `12s` — compact elapsed-time tag for the lifecycle lines. */
function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h${m % 60 ? `${m % 60}m` : ""}`
  const d = Math.floor(h / 24)
  return `${d}d${h % 24 ? `${h % 24}h` : ""}`
}

export { color }
