/**
 * agents — which agent harnesses from the bundled catalog the daemon can
 * actually spawn here.
 *
 * The adapter's `version_check` is an INSTALL-presence probe (what
 * `agentproto install` checks), which is not the same question: an adapter
 * spawned as `npx -y <bridge>@<pin>` (claude-code, codex, mastracode) runs
 * fine with nothing installed globally — npx fetches the pinned bridge on
 * first spawn. So for those, doctor checks what the spawn needs instead:
 * `npx` on PATH, the pinned package (cached or not), and the harness's own
 * CLI where the bridge drives one (`claude`, `codex`). Everything else keeps
 * the `version_check` probe; a probe that runs `node`/`npm`/`npx` rather
 * than the harness's own binary reports "available", never its version.
 */

import { join } from "node:path"
import { countUnneededKeys, type AgentCliHandle } from "@agentproto/harness"
import { isMissingAdapterPackageError } from "../../registry/adapter-bootstrap.js"
import { catalogByType } from "../../registry/catalog.js"
import { interpretVersionCheck } from "../../commands/install.js"
import { fetchHealth } from "../../commands/daemon.js"
import { fetchDaemonAgentEnv } from "../../commands/daemon/contract-wiring.js"
import type { OnboardingStep, StepCheck, StepContext } from "../types.js"
import { readManifestVersion } from "./_util.js"
// Missing companion CLI ⇒ the bridge is spawnable but not really usable ⇒ `warn`.
import { COMPANION_CLIS } from "./companion-clis.js"

const PROBE_TIMEOUT_MS = 8_000


/** Probes that run a toolchain binary, not the harness's own — their
 *  version says nothing about the harness. */
const TOOLCHAIN_PROBES = new Set(["node", "npm", "npx"])

type Handle = Pick<AgentCliHandle, "version_check" | "bin" | "bin_args">

type Presence =
  | { slug: string; name: string; state: "usable"; status: "ok" | "warn"; detail: string; version: string | null; fix?: string }
  | { slug: string; name: string; state: "stalePath"; resolved: string }
  /** `noPackage`: the adapter itself is not installed, the normal state on a
   *  new machine, which `agentproto install <slug>` handles. `unresolvable`:
   *  it is there but does not load, which installing again cannot fix. */
  | { slug: string; name: string; state: "absent" | "noPackage" | "unresolvable" }

const SEMVER = /(\d+\.\d+\.\d+[^\s)]*)/

/**
 * Recap B4 (doctor detects a stale daemon PATH): when a harness binary is
 * installed in the user's login shell but the running daemon's PATH (captured
 * at daemon start) lost that directory, the spawn will fail `ENOENT` even
 * though every CLI-side probe says "installed". The diagnosis runs only when
 * the daemon is up AND its /health carries the `path` field (older daemons
 * omit it) AND the login-shell probe resolves the binary — anything less and
 * there is nothing compared, so we fall back to the plain "absent" verdict.
 * Pure: (dirList, resolved) both strings — trivially unit-testable.
 */
export function isStaleDaemonPath(
  daemonPath: string | null | undefined,
  shellResolved: string | null,
): boolean {
  if (!daemonPath || !shellResolved) return false
  const dirs = daemonPath.split(":")
  const parent = shellResolved.replace(/[/\\][^/\\]+$/, "")
  return !dirs.includes(parent)
}

export function stalePathHint(slug: string, resolved: string): string {
  const bin = slug
  return (
    `${bin} is installed in your login shell (${resolved}) but not visible to the daemon ` +
    `(PATH captured at daemon start) — run \`agentproto daemon restart\``
  )
}

/** Detect the shell-side install of an absent adapter (recap B4). Returns the
 *  resolved binary path, or null. Never throws; never crosses the daemon. */
async function shellProbe(ctx: StepContext, slug: string): Promise<string | null> {
  const [execCmd, execArgs]: [string, string[]] =
    ctx.platform === "win32" ? ["cmd.exe", ["/d", "/s", "/c", `where ${slug}`]] : ["bash", ["-lc", `command -v ${slug}`]]
  const out = await ctx.exec(execCmd, execArgs, { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null)
  if (!out || out.code !== 0) return null
  const line = out.stdout.trim().split(/\r?\n/)[0]
  return line || null
}

function firstToken(cmd: string): string {
  return cmd.trim().split(/\s+/)[0] ?? ""
}

/** `@scope/name@1.2.3` / `name` → name + optional pinned version. */
export function parseNpxPackage(args: readonly string[]): { name: string; version: string | null } | null {
  const spec = args.find((a) => !a.startsWith("-"))
  if (!spec) return null
  const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0)
  return at > 0 ? { name: spec.slice(0, at), version: spec.slice(at + 1) || null } : { name: spec, version: null }
}

async function runVersionCheck(ctx: StepContext, check: Handle["version_check"]): Promise<string | null> {
  const out = await execShell(ctx, check.cmd, check.timeout_ms)
  const verdict = interpretVersionCheck(check, out.code, out.stdout)
  return verdict.ok ? verdict.message.replace(/^version /, "") : null
}

/** First semver printed by `<bin> --version`, or `null` when not on PATH. */
function execShell(ctx: StepContext, command: string, timeoutMs = PROBE_TIMEOUT_MS) {
  return ctx.platform === "win32"
    ? ctx.exec("cmd.exe", ["/d", "/s", "/c", command], { timeoutMs })
    : ctx.exec("bash", ["-lc", command], { timeoutMs })
}

async function cliVersion(ctx: StepContext, bin: string): Promise<string | null> {
  const out = await execShell(ctx, `${bin} --version`)
  if (out.code !== 0) return null
  return out.stdout.match(SEMVER)?.[1] ?? null
}

/** Versions of `name` sitting in npx's cache (`<npm cache>/_npx/<hash>/node_modules/<name>`). */
async function npxCachedVersions(ctx: StepContext, name: string): Promise<string[]> {
  const cacheRoot = join(ctx.env.npm_config_cache ?? join(ctx.homedir, ".npm"), "_npx")
  let entries: string[]
  try {
    entries = await ctx.fs.readdir(cacheRoot)
  } catch {
    return []
  }
  const versions = await Promise.all(
    entries.map((e) => readManifestVersion(ctx, join(cacheRoot, e, "node_modules", name, "package.json"))),
  )
  return versions.filter((v): v is string => v !== null)
}

async function probeNpx(
  ctx: StepContext,
  slug: string,
  name: string,
  handle: Handle,
): Promise<Presence> {
  const pkg = parseNpxPackage(handle.bin_args ?? [])
  const npx = await execShell(ctx, ctx.platform === "win32" ? "where npx" : "command -v npx")
  if (!pkg || npx.code !== 0) return { slug, name, state: "absent" }

  const cached = await npxCachedVersions(ctx, pkg.name)
  const label = pkg.name.includes("acp") ? "ACP bridge" : pkg.name
  const where = pkg.version
    ? `${label} via npx (v${pkg.version}, ${cached.includes(pkg.version) ? "cached" : "fetched on first spawn"})`
    : `${label} via npx (${cached.length > 0 ? "cached" : "fetched on first spawn"})`

  const companion = COMPANION_CLIS[slug]
  if (!companion) {
    return { slug, name, state: "usable", status: "ok", detail: where, version: pkg.version }
  }
  const version = await cliVersion(ctx, companion.bin)
  return version === null
    ? {
        slug,
        name,
        state: "usable",
        status: "warn",
        detail: `${where}, but \`${companion.bin}\` is not on PATH`,
        version: null,
        fix: companion.install,
      }
    : { slug, name, state: "usable", status: "ok", detail: `${companion.bin} ${version} · ${where}`, version }
}

async function probeAdapter(ctx: StepContext, slug: string, name: string): Promise<Presence> {
  let handle: Handle
  try {
    handle = await ctx.sources.resolveAdapterHandle(slug)
  } catch (err) {
    return { slug, name, state: isMissingAdapterPackageError(err, slug) ? "noPackage" : "unresolvable" }
  }
  // Runs inside the daemon from the adapter package itself: resolvable ⇒ spawnable.
  if (handle.bin === "in-process") {
    return { slug, name, state: "usable", status: "ok", detail: "available (in-process)", version: null }
  }
  const check = handle.version_check
  const ownProbe = !TOOLCHAIN_PROBES.has(firstToken(check.cmd))
  // npx adapters whose presence probe is a toolchain query (`npm ls -g …`)
  // are judged by what the npx spawn needs, not by a global install.
  if (handle.bin === "npx" && !ownProbe) return probeNpx(ctx, slug, name, handle)

  const version = await runVersionCheck(ctx, check)
  if (version !== null) {
    return ownProbe
      ? { slug, name, state: "usable", status: "ok", detail: `v${version}`, version }
      : { slug, name, state: "usable", status: "ok", detail: "available", version: null }
  }
  // Harness binary absent, but an npx adapter can still fetch it on spawn.
  return handle.bin === "npx" ? probeNpx(ctx, slug, name, handle) : { slug, name, state: "absent" }
}

/**
 * How many secret-looking variables this environment holds. An agent keeps at
 * most the one key of its own route; the rest is what the filter removes (or
 * would remove). Names only. `ctx.env` is the environment `doctor` runs in; the
 * daemon's own count is reported by the daemon. Read-only: nothing is written.
 */
function parseFilterMode(raw: unknown): "on" | "observe" | "off" | undefined {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : ""
  return v === "on" || v === "observe" || v === "off" ? v : undefined
}

async function envKeysCheck(ctx: StepContext): Promise<StepCheck> {
  // The daemon's own environment is what an agent inherits: ask the daemon when it runs.
  const config = await ctx.sources.loadConfig().catch(() => null)
  const health = config ? await fetchHealth({ config, fetchImpl: ctx.fetch }).catch(() => null) : null
  const fromDaemon = health ? await fetchDaemonAgentEnv(health.url, undefined, ctx.fetch) : undefined
  const local = countUnneededKeys(ctx.env)
  const { count, names } = fromDaemon ?? local
  const home = ctx.env.AGENTPROTO_HOME?.trim() || join(ctx.homedir, ".agentproto")
  const markerPath = join(home, "agent-env-filter.json")
  const forcedMode = parseFilterMode(ctx.env.AGENTPROTO_AGENT_ENV_FILTER)
  // Read through the step's own fs; the daemon decides (and writes) the marker on its first spawn.
  const marker = await ctx.fs
    .readFile(markerPath)
    .then(raw => parseFilterMode((JSON.parse(raw) as { mode?: unknown } | null)?.mode))
    .catch(() => undefined)
  const mode: string = fromDaemon?.mode ?? forcedMode ?? marker ?? "undecided"
  const where = fromDaemon ? "the daemon's environment" : "this environment (the daemon is not running or does not report)"
  // An older daemon may report agentEnv without `forced`; fall back to the
  // doctor shell's variable only when it explains the reported mode.
  const forced = fromDaemon
    ? (fromDaemon.forced ?? (forcedMode !== undefined && forcedMode === fromDaemon.mode))
    : forcedMode !== undefined
  const detail =
    count === 0
      ? `no secret-looking variable in ${where} (filter: ${mode})`
      : mode === "on"
        ? `${count} secret-looking variable(s) in ${where}; an agent gets only the key of its route (filter: on)`
        : mode === "undecided"
          ? `${count} secret-looking variable(s) in ${where}; the filter is not decided yet (the daemon starts it in on on a fresh install, observe on an existing one)`
          : `${count} secret-looking variable(s) in ${where}; with the filter ${mode}, an agent still inherits them`
  return {
    id: "agents.env-keys",
    title: "Secret-looking variables an agent could inherit",
    status: count === 0 || mode === "on" ? "ok" : "warn",
    detail,
    ...(count > 0 && mode !== "on"
      ? {
          fix: forced
            ? fromDaemon
              ? "unset AGENTPROTO_AGENT_ENV_FILTER in the daemon's environment or set it to on, then restart the daemon"
              : "unset AGENTPROTO_AGENT_ENV_FILTER or set it to on, then restart the daemon"
            : `write {"mode":"on"} to ${markerPath}, then restart the daemon`,
        }
      : {}),
    data: { count, mode, names },
  }
}

export const agentsStep: OnboardingStep = {
  id: "agents",
  title: "Agent harnesses",
  required: true,
  // Fans out a few local probes per catalog adapter (login shell,
  // `--version`s), run in parallel.
  timeoutMs: 20_000,
  async detect(ctx) {
    const entries = catalogByType("agent-cli")
    const results = await Promise.all(entries.map((e) => probeAdapter(ctx, e.slug, e.name)))

    // Recap B4: an absent adapter may actually be installed in the user's
    // shell, invisible to the daemon's start-time PATH. Only when something
    // probed absent, the daemon answers /health, and /health carries its
    // PATH does this extra comparison run (never probed on a dead daemon).
    const plainlyAbsent = results.filter((r) => r.state === "absent")
    if (plainlyAbsent.length > 0) {
      const config = await ctx.sources.loadConfig().catch(() => null)
      const health = await fetchHealth({ config: config ?? undefined, fetchImpl: ctx.fetch }).catch(() => null)
      if (config && health) {
        for (const r of plainlyAbsent) {
          const resolved = await shellProbe(ctx, r.slug)
          if (resolved && isStaleDaemonPath(health.path, resolved)) {
            results[results.indexOf(r)] = { slug: r.slug, name: r.name, state: "stalePath", resolved }
          }
        }
      }
    }

    const notInstalled = results.filter((r) => r.state === "absent" || r.state === "noPackage").map((r) => r.slug)
    const unresolvable = results.filter((r) => r.state === "unresolvable").map((r) => r.slug)

    const checks: StepCheck[] = []
    for (const r of results) {
      if (r.state === "stalePath") {
        checks.push({
          id: `agents.${r.slug}`,
          title: r.name,
          status: "warn",
          detail: stalePathHint(r.slug, r.resolved),
          fix: "agentproto daemon restart",
          data: { slug: r.slug, version: null },
        })
        continue
      }
      if (r.state !== "usable") continue
      checks.push({
        id: `agents.${r.slug}`,
        title: r.name,
        status: r.status,
        detail: r.detail,
        ...(r.fix ? { fix: r.fix } : {}),
        data: { slug: r.slug, version: r.version },
      })
    }
    const anythingFound = checks.some(
      (c) => c.status === "ok" || c.status === "warn",
    )
    if (!anythingFound) {
      checks.push({
        id: "agents.none",
        title: "Agent harnesses",
        status: "warn",
        detail:
          "none installed yet: OpenCode has free models and needs no account, " +
          "Claude Code (`agentproto install claude-code`) uses your Claude login",
        fix: "agentproto install opencode",
        data: { notInstalled, unresolvable },
      })
    } else if (notInstalled.length > 0) {
      checks.push({
        id: "agents.not-installed",
        title: "Not installed",
        status: "skipped",
        detail: notInstalled.join(", "),
        data: { notInstalled, unresolvable },
      })
    }
    checks.push(await envKeysCheck(ctx))
    return checks
  },
  async plan(checks, ctx, previous, options) {
    const windows = ctx.platform === "win32"
    const daemonRunning = previous.get("daemon")?.some(c => c.id === "daemon.health" && c.status === "ok")
    const claudeMissing = windows && checks.find(c => c.id === "agents.claude-code")?.fix === COMPANION_CLIS["claude-code"]?.install
    const summary = checks.find((c) => c.id === "agents.not-installed" || c.id === "agents.none")
    const notInstalled = stringList(summary?.data?.notInstalled)
    const unresolvable = new Set(stringList(summary?.data?.unresolvable))
    const requested = new Set(options?.installAgents ?? [])
    const alreadyUsable = new Set(
      checks.filter((c) => c.id.startsWith("agents.") && c.status === "ok").map((c) => c.id.slice("agents.".length)),
    )
    const candidates = catalogByType("agent-cli").filter(
      (e) =>
        !alreadyUsable.has(e.slug) &&
        ((windows && e.slug === "claude-code" && (claudeMissing || summary?.id === "agents.none")) ||
          (notInstalled.includes(e.slug) && !unresolvable.has(e.slug)) ||
          requested.has(e.slug)),
    )
    if (candidates.length === 0) return []
    // Nothing pre-selected unless `--install-agent` named it: an agent is
    // installed only when it is picked (or requested), so a plain `--yes`
    // installs none and tells the next command.
    const choices = candidates.map((e) => {
      const hint = e.slug === "opencode" ? "free models, no account needed" : e.hint
      return {
        value: e.slug,
        label: e.name,
        ...(hint ? { hint } : {}),
        ...(requested.has(e.slug) ? { default: true } : {}),
      }
    })
    const wantsRequested = choices.some((c) => c.default)
    return [
      {
        id: "agents.install",
        title: windows && daemonRunning
          ? "Install agent harnesses (Claude Code setup restarts the daemon and stops running sessions)"
          : "Install agent harnesses",
        default: wantsRequested,
        choices,
        streamsOutput: true,
        async apply(io, selected = []) {
          const failed: string[] = []
          for (const slug of selected) {
            if (await io.verbs.install([slug]) !== 0) {
              failed.push(slug)
              continue
            }
            if (!windows || slug !== "claude-code") continue
            if (daemonRunning && await io.verbs.daemon(["restart"]) !== 0) failed.push("daemon restart")
          }
          return failed.length === 0
            ? { ok: true, detail: `installed ${selected.join(", ")}` }
            : { ok: false, detail: `failed: ${failed.join(", ")}` }
        },
      },
    ]
  },
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []
}
