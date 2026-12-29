/**
 * daemon — is the daemon answering `/health`, and is it installed as a
 * launchd / systemd --user / Task Scheduler service (or, on Linux without a
 * usable systemd user session, running as a detached pidfile daemon) with a
 * fresh PATH. Reuses `commands/daemon.ts`'s probes and backend detection;
 * never kickstarts, rewrites, or reloads anything.
 */

import {
  LAUNCHD_LABEL,
  SCHTASKS_TASK_NAME,
  SYSTEMD_UNIT_NAME,
  computeFreshDaemonPath,
  detectLinuxDaemonMode,
  detectSystemdLinger,
  extractPlistPathValue,
  extractUnitPathValue,
  fetchHealth,
  globalNodeModulesDir,
  humaniseUptime,
  launchdPlistPath,
  linuxPidfilePath,
  pathNeedsRefresh,
  systemdUnitPath,
  winDaemonShimCommand,
  winStartupScriptPath,
  winLegacyStartupScriptPath,
  winExecutionPolicyBlocksScripts,
  WIN_EXECUTION_POLICY_PROBE,
  type DaemonHealthInfo,
  type LinuxDaemonMode,
} from "../../commands/daemon.js"
import { catalogByType } from "../../registry/catalog.js"
import { constants as fsConstants } from "node:fs"
import { join } from "node:path"
import type { OnboardingStep, SetupAction, StepCheck, StepContext } from "../types.js"
import { resolveDaemonPort } from "../../daemon-target.js"
import { readText, tildify } from "./_util.js"

interface HealthResult {
  check: StepCheck
  /** The `/health` body when reachable, else `null` — the node/adapter check
   *  needs the daemon's Node binary (`info.node`). */
  info: DaemonHealthInfo | null
}

/** Under Restricted/AllSigned, a bare `agentproto` resolves to the
 *  agentproto.ps1 shim first and is refused, so every `agentproto daemon ...`
 *  hint (install, start, restart) would fail before doing anything. Rewrite
 *  them to the .cmd shim. Probes only when there is a fix to show, so a
 *  healthy Windows host pays nothing; an unreadable policy keeps the plain
 *  commands. */
async function applyWinScriptPolicyHints(
  ctx: StepContext,
  checks: StepCheck[],
): Promise<void> {
  const fixable = checks.filter(c => c.fix?.startsWith("agentproto daemon "))
  if (fixable.length === 0) return
  const out = await ctx.exec(
    WIN_EXECUTION_POLICY_PROBE.cmd,
    WIN_EXECUTION_POLICY_PROBE.args,
    { timeoutMs: 3_000 },
  )
  const policy = out.code === 0 ? out.stdout : null
  if (!winExecutionPolicyBlocksScripts(policy)) return
  for (const check of fixable) {
    if (check.fix) check.fix = winDaemonShimCommand(check.fix, policy)
  }
}

async function checkHealth(ctx: StepContext, serviceInstalled: boolean): Promise<HealthResult> {
  const config = await ctx.sources.loadConfig()
  let port = 18790
  try {
    port = resolveDaemonPort({ env: process.env, ...(typeof config.daemon?.port === "number" ? { configPort: config.daemon.port } : {}) }).port
  } catch {
    port = config.daemon?.port ?? 18790
  }
  const info = await fetchHealth({ config, fetchImpl: ctx.fetch })
  const managedFix =
    ctx.platform === "win32" || ctx.platform === "linux"
      ? serviceInstalled
        ? "agentproto daemon start"
        : "agentproto daemon install"
      : null
  if (!info) {
    return {
      info: null,
      check: {
        id: "daemon.health",
        title: "Daemon /health",
        status: "missing",
        detail: `not reachable on port ${port}`,
        fix:
          ctx.platform === "darwin"
            ? serviceInstalled
              ? "agentproto daemon start"
              : "agentproto daemon install"
            : managedFix ?? "agentproto serve",
        data: { port, reachable: false },
      },
    }
  }
  const data = {
    port,
    reachable: true,
    url: info.url,
    version: info.version ?? null,
    uptimeMs: info.uptimeMs ?? null,
    pid: info.pid ?? null,
  }
  const up = info.uptimeMs !== undefined ? `, up ${humaniseUptime(info.uptimeMs)}` : ""
  const version = info.version ? `v${info.version}` : "unknown version"
  if (info.version && info.version !== ctx.cliVersion) {
    return {
      info,
      check: {
        id: "daemon.health",
        title: "Daemon /health",
        status: "warn",
        detail: `${version}${up} at ${info.url}, but this CLI is v${ctx.cliVersion}`,
        fix: ctx.platform === "darwin" || ctx.platform === "linux" ? "agentproto daemon restart" : managedFix ?? "restart `agentproto serve`",
        data,
      },
    }
  }
  return {
    info,
    check: { id: "daemon.health", title: "Daemon /health", status: "ok", detail: `${version}${up} at ${info.url}`, data },
  }
}

async function effectiveDaemonWorkspace(ctx: StepContext, info?: DaemonHealthInfo | null): Promise<string> {
  if (info?.workspace && info.workspace.trim().length > 0) return info.workspace
  const config = await ctx.sources.loadConfig().catch(() => ({}) as { daemon?: { workspace?: string } })
  return config.daemon?.workspace ?? ctx.homedir
}

async function checkDaemonWorkspaceWritable(ctx: StepContext, info?: DaemonHealthInfo | null): Promise<StepCheck | null> {
  const workspace = await effectiveDaemonWorkspace(ctx, info)
  if (workspace === "/") {
    return {
      id: "daemon.workspace",
      title: "Daemon workspace",
      status: "warn",
      detail: "effective daemon workspace is `/`; local sidecar state cannot be created there",
      fix: 'agentproto config set daemon.workspace "$HOME" && agentproto daemon install && agentproto daemon restart',
      data: { workspace },
    }
  }
  try {
    await ctx.fs.access(workspace, fsConstants.W_OK)
    return null
  } catch {
    return {
      id: "daemon.workspace",
      title: "Daemon workspace",
      status: "warn",
      detail: `effective daemon workspace is not writable: ${workspace}`,
      fix: "agentproto config set daemon.workspace <writable-path> && agentproto daemon install && agentproto daemon restart",
      data: { workspace },
    }
  }
}

/** Message-delivery warnings the daemon raised (one per receiver): a Claude Code
 *  session in bypassPermissions was messaged while it would hold the wake. */
function pushWakeWarnings(checks: StepCheck[], info: DaemonHealthInfo): void {
  const held = (info.warnings ?? []).filter((w) => w.kind === "held-by-receiver-bypass")
  if (held.length === 0) return
  checks.push({
    id: "daemon.wake",
    title: "Waking Claude Code sessions in bypassPermissions",
    status: "warn",
    detail: `${held.map((w) => w.sessionId).join(", ")} hold messages from other sessions until crossSessionInbound is "accept"`,
    fix: "agentproto doctor --fix",
    data: { sessions: held.map((w) => w.sessionId) },
  })
}

/**
 * A daemon whose registry entry could not be written still answers /health (status "degraded", `daemonRegistry.ok === false`), but
 * clients that look a daemon up by its entry will not find it. Reported as a check of its own, with the error code: `daemon.health`
 * stays "ok", because the installers take anything else for an absent daemon and install it again.
 */
function pushRegistryWarning(checks: StepCheck[], info: DaemonHealthInfo): void {
  if (info.daemonRegistry?.ok !== false) return
  const code = info.daemonRegistry.code ?? "unknown"
  checks.push({
    id: "daemon.registry",
    title: "Daemon registry entry",
    status: "warn",
    detail:
      `the daemon could not write its registry entry (${code}); clients that look it up there will not find it. ` +
      "Fix the cause (a full disk, the permissions of the daemon's daemons/ directory): the daemon tries again every minute, no restart is needed",
    data: { code },
  })
}

/**
 * F4 — node/adapter mismatch. Global `@agentproto/adapter-*` packages resolve
 * relative to the CLI's own install (`registry/manifest-loader.ts`'s
 * `createRequire(import.meta.url)`), which lives under whichever Node
 * installed the CLI. After an nvm/fnm switch the daemon can be running a
 * DIFFERENT Node than the one the user just installed adapters under: that
 * Node's global install has no adapters, so `agent_start` fails
 * `adapter "<x>" could not be resolved` while the packages look installed.
 *
 * `/health` reports the daemon's Node (`info.node`); compare it against this
 * CLI's Node and, when the two differ, ask each Node's global install whether
 * it can see the catalog's adapters. Any adapter this CLI's Node resolves but
 * the daemon's does not is the mismatch — warn with the exact reinstall
 * command. Same Node (the common case), an older daemon without `node`, or no
 * divergence in what resolves ⇒ nothing to report (the `agents` step already
 * covers genuinely-uninstalled adapters).
 */
async function checkNodeAdapterMismatch(ctx: StepContext, info: DaemonHealthInfo): Promise<StepCheck | null> {
  const daemonNode = info.node
  if (!daemonNode) return null
  const cliNode = ctx.sources.nodeExecPath()
  if (globalNodeModulesDir(daemonNode, ctx.platform) === globalNodeModulesDir(cliNode, ctx.platform)) return null
  const missing = catalogByType("agent-cli").filter(
    (entry) =>
      ctx.sources.resolveAdapterPackage(entry.slug, cliNode) !== null &&
      ctx.sources.resolveAdapterPackage(entry.slug, daemonNode) === null,
  )
  if (missing.length === 0) return null
  const slugs = missing.map((entry) => entry.slug)
  const packages = missing.map((entry) => entry.packageName ?? `@agentproto/adapter-${entry.slug}`)
  return {
    id: "daemon.node-adapters",
    title: "Adapters / Node version",
    status: "warn",
    detail:
      `the daemon runs ${daemonNode}, but ${slugs.join(", ")} resolve only under this ` +
      `CLI's Node (${cliNode}) — the daemon can't see them`,
    fix: `npm i -g ${packages.join(" ")}`,
    data: { daemonNode, cliNode, missing: slugs },
  }
}

async function checkService(
  ctx: StepContext,
  plistXml: string | null,
  plistPath: string,
): Promise<StepCheck> {
  if (plistXml === null) {
    return {
      id: "daemon.service",
      title: "launchd service",
      status: "warn",
      detail: "not installed (a foreground `agentproto serve` also works)",
      fix: "agentproto daemon install",
      data: { plist: plistPath, installed: false, loaded: false },
    }
  }
  const out = await ctx.exec("launchctl", ["print", `gui/${ctx.uid ?? 0}/${LAUNCHD_LABEL}`], { timeoutMs: 3_000 })
  const loaded = out.code === 0
  const pid = out.stdout.match(/^\s*pid\s*=\s*(\d+)/m)?.[1]
  const data = { plist: plistPath, installed: true, loaded, pid: pid ? Number(pid) : null }
  return loaded
    ? { id: "daemon.service", title: "launchd service", status: "ok", detail: `loaded${pid ? ` (pid ${pid})` : ""}`, data }
    : {
        id: "daemon.service",
        title: "launchd service",
        status: "warn",
        detail: `${tildify(ctx, plistPath)} exists but is not loaded`,
        fix: "agentproto daemon install",
        data,
      }
}

async function checkTask(
  ctx: StepContext,
  taskName: string,
): Promise<StepCheck> {
  const appData = ctx.env.APPDATA ?? join(ctx.homedir, "AppData", "Roaming")
  const startup = winStartupScriptPath(ctx.homedir, appData)
  if (await ctx.fs.access(startup, fsConstants.F_OK).then(() => true, () => false)) {
    return {
      id: "daemon.service",
      title: "Startup launcher",
      status: "ok",
      detail: "registered to start at sign-in",
      data: { startup, installed: true },
    }
  }
  const legacy = winLegacyStartupScriptPath(ctx.homedir, appData)
  if (await ctx.fs.access(legacy, fsConstants.F_OK).then(() => true, () => false)) {
    return {
      id: "daemon.service",
      title: "Startup launcher",
      status: "warn",
      detail: "registered to start at sign-in with a visible console",
      fix: "agentproto daemon install",
      data: { startup: legacy, installed: true },
    }
  }
  const out = await ctx.exec("schtasks", ["/Query", "/TN", taskName], { timeoutMs: 3_000 })
  if (out.code !== 0) {
    return {
      id: "daemon.service",
      title: "Scheduled task",
      status: "warn",
      detail: "not registered (a foreground `agentproto serve` also works)",
      fix: "agentproto daemon install",
      data: { task: taskName, installed: false, running: false },
    }
  }
  const running = /^\s*Status:\s*Running/im.test(out.stdout)
  return {
    id: "daemon.service",
    title: "Scheduled task",
    status: "ok",
    detail: running ? "registered · running" : "registered",
    data: { task: taskName, installed: true, running },
  }
}

/** The Linux service check, systemd-user mode: unit installed? active?
 *  Same three-part shape as the launchd/task checks. */
async function checkSystemdService(
  ctx: StepContext,
  unitPath: string,
): Promise<StepCheck> {
  const unit = await readText(ctx, unitPath)
  if (unit === null) {
    return {
      id: "daemon.service",
      title: "systemd --user service",
      status: "warn",
      detail: "not installed (a foreground `agentproto serve` also works)",
      fix: "agentproto daemon install",
      data: { mode: "systemd", unit: unitPath, installed: false, active: false },
    }
  }
  const out = await ctx.exec("systemctl", ["--user", "is-active", SYSTEMD_UNIT_NAME], { timeoutMs: 3_000 })
  const active = out.code === 0 && out.stdout.trim() === "active"
  const data = { mode: "systemd", unit: unitPath, installed: true, active }
  return active
    ? { id: "daemon.service", title: "systemd --user service", status: "ok", detail: "active", data }
    : {
        id: "daemon.service",
        title: "systemd --user service",
        status: "warn",
        detail: `${tildify(ctx, unitPath)} exists but is not active`,
        fix: "agentproto daemon start",
        data,
      }
}

/** The Linux service check, pidfile-fallback mode (no usable systemd user
 *  session): is a detached serve's pidfile recorded? Liveness itself is the
 *  `daemon.health` check's job — this one is read-only. */
async function checkPidfileService(ctx: StepContext): Promise<StepCheck> {
  const pidPath = linuxPidfilePath(ctx.homedir)
  const raw = await readText(ctx, pidPath)
  const pid = raw === null ? Number.NaN : Number.parseInt(raw.trim(), 10)
  const installed = Number.isFinite(pid) && pid > 0
  return {
    id: "daemon.service",
    title: "Detached serve (pidfile)",
    status: installed ? "ok" : "warn",
    detail: installed
      ? `pidfile present (pid ${pid})`
      : "no usable systemd user session — a detached serve is managed through a pidfile",
    ...(installed ? {} : { fix: "agentproto daemon start" }),
    data: { mode: "pidfile", pidfile: pidPath, installed, pid: installed ? pid : null },
  }
}

/** Lingering decides whether the systemd --user service survives logout on a
 *  headless box. Warn-only (never fails doctor); the fix is the exact
 *  command — we never run enable-linger ourselves. */
async function checkLinger(ctx: StepContext): Promise<StepCheck | null> {
  const linger = await detectSystemdLinger((cmd, args, opts) => ctx.exec(cmd, args, opts))
  if (linger !== false) return null
  return {
    id: "daemon.linger",
    title: "User lingering",
    status: "warn",
    detail: "off — the systemd service stops at logout (headless boxes lose it)",
    fix: "loginctl enable-linger $USER",
    data: { lingering: false },
  }
}

/** Linux detect: the SAME backend detection the `daemon` verb uses — a
 *  usable systemd user session ⇒ unit checks (+ lingering); otherwise the
 *  pidfile-fallback checks. Never the old "no service manager support". */
async function detectLinux(ctx: StepContext): Promise<StepCheck[]> {
  const mode: LinuxDaemonMode = await detectLinuxDaemonMode((cmd, args, opts) => ctx.exec(cmd, args, opts))
  const service =
    mode === "systemd"
      ? await checkSystemdService(ctx, systemdUnitPath(ctx.homedir))
      : await checkPidfileService(ctx)
  const health = await checkHealth(
    ctx,
    // Pidfile mode has no "install" step — `daemon start` is the fix in both
    // of its states; systemd mode only suggests `start` once the unit exists.
    service.data?.mode === "pidfile" || service.data?.installed === true,
  )
  const checks: StepCheck[] = [health.check, service]
  if (mode === "systemd") {
    const linger = await checkLinger(ctx)
    if (linger) checks.push(linger)
    const unit = await readText(ctx, systemdUnitPath(ctx.homedir))
    if (unit !== null) checks.push(await checkPlistPath(ctx, unit, extractUnitPathValue))
  }
  if (health.info) {
    pushWakeWarnings(checks, health.info)
    pushRegistryWarning(checks, health.info)
    const mismatch = await checkNodeAdapterMismatch(ctx, health.info)
    if (mismatch) checks.push(mismatch)
  }
  const workspace = await checkDaemonWorkspaceWritable(ctx, health.info)
  if (workspace) checks.push(workspace)
  return checks
}

async function checkPlistPath(
  ctx: StepContext,
  plistXml: string,
  /** How to pull the baked PATH back out — the plist XML extractor by
   *  default, the unit-file extractor for the Linux systemd branch. */
  extract: (raw: string) => string | null = extractPlistPathValue,
): Promise<StepCheck> {
  const current = extract(plistXml)
  const probed = await ctx.sources.loginShellPath().catch(() => null)
  if (probed === null) {
    return {
      id: "daemon.path",
      title: "Service PATH",
      status: "warn",
      detail: "not checked: could not probe the login-shell PATH",
    }
  }
  const fresh = await computeFreshDaemonPath(async () => probed)
  return pathNeedsRefresh(current, fresh)
    ? {
        id: "daemon.path",
        title: "Service PATH",
        status: "warn",
        detail: "the daemon's PATH is older than your shell's (CLIs installed since may be invisible to it)",
        fix: "agentproto daemon restart",
      }
    : { id: "daemon.path", title: "Service PATH", status: "ok", detail: "matches your login shell" }
}

export const daemonStep: OnboardingStep = {
  id: "daemon",
  title: "Daemon",
  required: true,
  async detect(ctx) {
    if (ctx.platform === "win32") {
      const task = await checkTask(ctx, SCHTASKS_TASK_NAME)
      const installed = task.data?.installed === true
      const health = await checkHealth(ctx, installed)
      const checks = [health.check, task]
      if (health.info) {
        pushWakeWarnings(checks, health.info)
        pushRegistryWarning(checks, health.info)
        const mismatch = await checkNodeAdapterMismatch(ctx, health.info)
        if (mismatch) checks.push(mismatch)
      }
      const workspace = await checkDaemonWorkspaceWritable(ctx, health.info)
      if (workspace) checks.push(workspace)
      await applyWinScriptPolicyHints(ctx, checks)
      return checks
    }
    if (ctx.platform === "linux") {
      return detectLinux(ctx)
    }
    if (ctx.platform !== "darwin") {
      const health = await checkHealth(ctx, false)
      const checks: StepCheck[] = [
        health.check,
        {
          id: "daemon.service",
          title: "Service manager",
          status: "warn",
          detail: `no service manager support on ${ctx.platform}, run \`agentproto serve\``,
          fix: "agentproto serve",
        },
      ]
      if (health.info) {
        pushWakeWarnings(checks, health.info)
        pushRegistryWarning(checks, health.info)
        const mismatch = await checkNodeAdapterMismatch(ctx, health.info)
        if (mismatch) checks.push(mismatch)
      }
      const workspace = await checkDaemonWorkspaceWritable(ctx, health.info)
      if (workspace) checks.push(workspace)
      return checks
    }
    const plistPath = launchdPlistPath(ctx.homedir)
    const plistXml = await readText(ctx, plistPath)
    const health = await checkHealth(ctx, plistXml !== null)
    const checks = [health.check, await checkService(ctx, plistXml, plistPath)]
    if (plistXml !== null) checks.push(await checkPlistPath(ctx, plistXml))
    if (health.info) {
      pushWakeWarnings(checks, health.info)
      pushRegistryWarning(checks, health.info)
      const mismatch = await checkNodeAdapterMismatch(ctx, health.info)
      if (mismatch) checks.push(mismatch)
    }
    const workspace = await checkDaemonWorkspaceWritable(ctx, health.info)
    if (workspace) checks.push(workspace)
    return checks
  },
  async plan(checks, ctx) {
    const health = checks.find((c) => c.id === "daemon.health")
    const service = checks.find((c) => c.id === "daemon.service")
    const path = checks.find((c) => c.id === "daemon.path")
    const actions: SetupAction[] = []
    if (ctx.platform === "win32") {
      // The hint may be `agentproto.cmd daemon install` when the PowerShell
      // policy blocks the .ps1 shim, so recognise either spelling.
      if (service?.status === "warn" && service.fix?.endsWith("daemon install")) {
        actions.push({
          id: "daemon.install",
          title: "Configure the daemon to start at sign-in and start it",
          default: true,
          async apply(io) {
            const installed = await io.verbs.daemon(["install"])
            if (installed !== 0) return { ok: false, detail: `daemon install exited ${installed}` }
            const started = await io.verbs.daemon(["start"])
            return started === 0 ? { ok: true, detail: "installed and started" } : { ok: false, detail: `daemon start exited ${started}` }
          },
        })
      } else if (health?.status === "missing") {
        actions.push({
          id: "daemon.start",
          title: "Start the daemon",
          default: true,
          async apply(io) {
            const code = await io.verbs.daemon(["start"])
            return code === 0 ? { ok: true, detail: "started" } : { ok: false, detail: `daemon start exited ${code}` }
          },
        })
      }
      return actions
    }
    if (ctx.platform === "linux") {
      // Same shape as the win32/darwin branches: install when the service
      // isn't registered, start when it is but the daemon is down, restart
      // for staleness. `daemon install` itself picks the backend (systemd
      // --user, or the detached pidfile fallback on boxes with no user
      // session).
      if (service?.status === "warn" && service.fix === "agentproto daemon install") {
        actions.push({
          id: "daemon.install",
          title: "Install the daemon as a systemd --user service and start it",
          default: true,
          async apply(io) {
            const installed = await io.verbs.daemon(["install"])
            if (installed !== 0) return { ok: false, detail: `daemon install exited ${installed}` }
            const started = await io.verbs.daemon(["start"])
            return started === 0 ? { ok: true, detail: "installed and started" } : { ok: false, detail: `daemon start exited ${started}` }
          },
        })
      } else if (health?.status === "missing") {
        actions.push({
          id: "daemon.start",
          title: "Start the daemon",
          default: true,
          async apply(io) {
            const code = await io.verbs.daemon(["start"])
            return code === 0 ? { ok: true, detail: "started" } : { ok: false, detail: `daemon start exited ${code}` }
          },
        })
      }
      const linuxStale = [
        health?.status === "warn" ? "it runs a different version than this CLI" : null,
        path?.status === "warn" ? "its PATH is stale" : null,
      ].filter((r): r is string => r !== null)
      if (linuxStale.length > 0 && actions.length === 0) {
        actions.push({
          id: "daemon.restart",
          title: `Restart the daemon (${linuxStale.join(", ")}; running sessions are stopped)`,
          default: false,
          async apply(io) {
            const code = await io.verbs.daemon(["restart"])
            return code === 0 ? { ok: true, detail: "restarted" } : { ok: false, detail: `daemon restart exited ${code}` }
          },
        })
      }
      return actions
    }
    if (ctx.platform !== "darwin") {
      if (health?.status === "missing") {
        actions.push({
          id: "daemon.serve",
          title: "Start `agentproto serve` in the background",
          default: true,
          async apply(io) {
            const port = await io.verbs.ensureDaemon()
            return port === null
              ? { ok: false, detail: "the daemon did not answer /health — run `agentproto serve` in a terminal" }
              : { ok: true, detail: `daemon up on port ${port}` }
          },
        })
      }
      return actions
    }
    if (service?.status === "warn" && service.fix === "agentproto daemon install") {
      actions.push({
        id: "daemon.install",
        title: "Install the daemon as a login service (launchd) and start it",
        default: true,
        async apply(io) {
          const installed = await io.verbs.daemon(["install"])
          if (installed !== 0) return { ok: false, detail: `daemon install exited ${installed}` }
          const started = await io.verbs.daemon(["start"])
          return started === 0 ? { ok: true, detail: "installed and started" } : { ok: false, detail: `daemon start exited ${started}` }
        },
      })
    } else if (health?.status === "missing") {
      actions.push({
        id: "daemon.start",
        title: "Start the daemon",
        default: true,
        async apply(io) {
          const code = await io.verbs.daemon(["start"])
          return code === 0 ? { ok: true, detail: "started" } : { ok: false, detail: `daemon start exited ${code}` }
        },
      })
    }
    const stale = [
      health?.status === "warn" ? "it runs a different version than this CLI" : null,
      path?.status === "warn" ? "its PATH is stale" : null,
    ].filter((r): r is string => r !== null)
    if (stale.length > 0 && actions.length === 0) {
      actions.push({
        id: "daemon.restart",
        title: `Restart the daemon (${stale.join(", ")}; running sessions are stopped)`,
        default: false,
        async apply(io) {
          const code = await io.verbs.daemon(["restart"])
          return code === 0 ? { ok: true, detail: "restarted" } : { ok: false, detail: `daemon restart exited ${code}` }
        },
      })
    }
    return actions
  },
}
