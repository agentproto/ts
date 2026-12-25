/**
 * Wraps an agent-cli child's spawn argv through the shared OS-level
 * confinement backends (`@agentproto/command-sandbox` — macOS Seatbelt /
 * Linux bubblewrap), the same backends `@agentproto/runtime`'s
 * `command_execute` tool already wraps ALLOWLISTED commands through. This
 * confines the adapter's OWN process tree — the harness-agnostic
 * enforcement an ACP permission seam can never provide, since it only sees
 * tool calls the adapter chooses to report, not what an in-process Bash
 * actually touches.
 *
 * Used by both spawn sites in this package: the long-lived ACP/MCP arm
 * (`define-agent-cli.ts`) and the per-turn print-protocol arm
 * (`protocol/print-arm.ts`).
 */

import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import {
  loadAdapterSpawnSandboxConfig,
  resolveCommandSandbox,
  type SandboxMode,
  type SandboxPolicy,
  type SandboxWriteScope,
  type SandboxZones,
} from "@agentproto/command-sandbox"
import { confinedNodeReadPaths, movedAgentprotoHome } from "./confined-node-paths.js"

/**
 * Directories OUTSIDE the workspace, under `$HOME`, that a confined adapter
 * child needs WRITE access to just to function — toolchain self-management
 * (pnpm/npm) plus the adapter's own runtime bookkeeping. Read access to
 * `~/.npmrc` etc. is covered by Seatbelt's `allow default` / bwrap's
 * ro-bind-try of system dirs already; these are specifically the
 * WRITE-needing paths, all empirically required (2026-07-22) running a REAL
 * `npx`-spawned `claude-agent-acp` child under `workspace` mode:
 *
 * - pnpm/npm toolchain: a pnpm self-update or global install fails
 *   otherwise — documented in `@agentproto/command-sandbox`'s own module
 *   doc for the `command_execute` use of these same backends.
 * - `~/.claude/session-env/<sessionId>`: Claude Code's own Bash-tool
 *   session bookkeeping directory (empty per-session dirs it creates
 *   itself) — without write access here every Bash tool call in the
 *   confined child fails with EPERM before the command even runs, since
 *   the tool can't create its own scratch dir. Narrowly scoped to
 *   `session-env` rather than all of `~/.claude` (which also holds
 *   settings/credentials this confinement should NOT grant write access
 *   to). Harmless to include for non-claude-code adapters — a directory
 *   that doesn't exist is simply not bound (bwrap `--bind-try`) / not
 *   matched (Seatbelt subpath allow on a nonexistent path is a no-op).
 */
export function defaultToolchainWritePaths(): string[] {
  const home = homedir()
  return [
    join(home, "Library", "pnpm", ".tools"), // macOS pnpm self-managed toolchain
    join(home, ".local", "share", "pnpm"), // Linux pnpm self-managed toolchain
    join(home, ".npm"), // npm cache — self-update / global installs
    join(home, ".claude", "session-env"), // claude-code's own Bash-tool session bookkeeping
  ]
}

/**
 * pnpm/npm config files OUTSIDE the workspace that need READ access — without
 * these, pnpm still limps along on its built-in defaults but prints an EPERM
 * warning on every invocation (empirically observed 2026-07-22 running
 * `pnpm --version` / `pnpm store path` inside a real confined adapter child)
 * and silently ignores whatever the operator configured there (registry
 * mirrors, auth tokens for private registries, …). Same footgun
 * `@agentproto/command-sandbox`'s own module doc already documents for the
 * `command_execute` use of these backends.
 *
 * Also covers the git/gh keychain-backed credential gap flagged by PR 6a's
 * empirical verification: under `workspace` mode, a confined `git ls-remote`
 * failed with `unable to access '~/.gitconfig': Operation not permitted` and
 * a confined `gh auth status` failed with `open '~/.config/gh/config.yml':
 * operation not permitted` — BEFORE either tool ever reached the OS
 * keychain, because their own config files live under the denied `$HOME`
 * subtree and only metadata (stat/lstat), not content, is re-allowed there.
 * Re-verified 2026-07-23: re-allowing `~/.gitconfig` + `~/.config/git` +
 * `~/.config/gh` (content read) fixes both commands; `gh auth status` then
 * still failed one more level down — `git-credential-osxkeychain get`
 * silently returned nothing under confinement (vs. a full credential record
 * unconfined) even with `~/Library/Keychains` reachable via `allow default`'s
 * mach-lookup to securityd. Adding `~/Library/Keychains` here (content read,
 * not just the mach-IPC path `allow default` already permits) fixed it: the
 * client-side keychain lookup needs to read its own keychain database file,
 * not only talk to securityd over XPC. READ-ONLY is deliberate — an agent
 * should be able to RETRIEVE a stored credential to authenticate a push, but
 * granting WRITE would let a confined process tamper with the host's real
 * keychain (`git credential-osxkeychain store/erase`); that's out of scope
 * and not needed for the push/fetch flows this gap was blocking.
 *
 * Linux has no equivalent OS keychain this backend integrates with (`gh`/git
 * there typically use libsecret/gnome-keyring over D-Bus, or a plaintext
 * `.git-credentials` store) — see `command-sandbox-wrap.ts`'s module doc for
 * the documented workaround under bwrap.
 */
export function defaultToolchainReadPaths(): string[] {
  const home = homedir()
  return [
    join(home, ".npmrc"),
    join(home, "Library", "Preferences", "pnpm", "rc"),
    join(home, ".gitconfig"), // git's own global config (credential.helper, user.*, …)
    join(home, ".config", "git"), // XDG git config fallback
    join(home, ".config", "gh"), // gh's config.yml + hosts.yml
    join(home, "Library", "Keychains"), // macOS Keychain DB — git/gh credential retrieval (read-only; see doc above)
  ]
}

/**
 * Expand an adapter's declared {@link AgentCliDefinition.confinedReadPaths}
 * into absolute sandbox grants. `~/…` anchors at the operator's home (the
 * manifest is authored once, not per machine); a leading `$VAR` or `${VAR}`
 * is read from the SPAWN env, so a caller that overrides XDG_CONFIG_HOME
 * grants the directory the CLI will actually read. A token whose variable is
 * unset drops the path (there is nothing to grant). Anything else passes
 * through as-is. Purely lexical: a path that does not exist is harmless
 * (Seatbelt ignores a nonexistent subpath allow, bwrap uses `--ro-bind-try`).
 * For WRITE grants (`confinedWritePaths`) a missing path is NOT harmless under
 * bwrap (`--bind-try` skips it): the caller creates it first.
 */
export function resolveConfinedReadPaths(
  paths: readonly string[] | undefined,
  home: string = homedir(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const out: string[] = []
  for (const p of paths ?? []) {
    const token = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(.*)$/.exec(p)
    let expanded: string
    if (token) {
      const value = env[token[1] ?? token[2] ?? ""]
      if (value === undefined || value === "") continue
      expanded = value + (token[3] ?? "")
    } else {
      expanded = p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p
    }
    out.push(expanded)
  }
  return out
}

/**
 * Expand the paths of a CLOSURE (`unreadable`): `~/…` against the operator's
 * home, absolute paths as they are. Unlike {@link resolveConfinedReadPaths},
 * which may drop a path it cannot resolve (nothing to grant), a closure must
 * never shrink in silence, so a `$VAR`, a relative path or anything that is
 * not a non-empty string is refused.
 */
export function resolveUnreadablePaths(paths: readonly string[], home: string = homedir()): string[] {
  return paths.map(p => {
    if (typeof p !== "string" || p.length === 0) {
      throw new Error(`commandSandboxUnreadable: every path must be a non-empty string (got ${JSON.stringify(p)}).`)
    }
    if (p.startsWith("~/")) return join(home, p.slice(2))
    if (p.startsWith("/")) return p
    throw new Error(
      `commandSandboxUnreadable: "${p}" must be an absolute path or start with "~/" ` +
        `(no $VAR, no relative path): refusing to close fewer paths than asked.`,
    )
  })
}

/**
 * bwrap shows only what is bound, so a link such as `<prefix>/bin/npx` does not
 * exist in there even though the script it leads to does: name the script. Same
 * for a link in the home to a program outside it. Names a path, opens none.
 */
export function visibleBin(bin: string, granted: readonly string[], home: string = homedir()): string {
  if (!isAbsolute(bin)) return bin
  let realHome = home
  try {
    realHome = realpathSync(home)
  } catch {
    // A home that does not exist changes nothing for what is granted.
  }
  try {
    const target = realpathSync(bin)
    const homes = [home, realHome].map(h => `${h.replace(/\/+$/, "")}/`)
    const leavesHome = homes.some(h => bin.startsWith(h)) && !homes.some(h => target.startsWith(h))
    return leavesHome || granted.some(p => target === p || target.startsWith(`${p}/`)) ? target : bin
  } catch {
    return bin
  }
}

export interface WrapAgentCliSpawnOptions {
  /**
   * `undefined` ⇒ this call site didn't explicitly choose a mode — falls
   * back to the workspace's `.agentproto/command-sandbox.json`
   * `adapterSpawn.mode` (or `ADAPTER_COMMAND_SANDBOX_MODE_ENV`), and only
   * stays unconfined if THAT also resolves to `undefined` (no file, no
   * `adapterSpawn` key). An explicit mode here (from `agent_start`'s
   * `commandSandbox` param) always wins over the config file — see the
   * module's config-key doc in `@agentproto/command-sandbox` for why the
   * two are independent.
   */
  mode: SandboxMode | undefined
  /** The confinement boundary — normally the session's cwd. Also the
   *  anchor `.agentproto/command-sandbox.json` is read from. */
  cwd: string
  /**
   * Extra write-capable paths beyond the default toolchain set (e.g. the
   * per-spawn `CLAUDE_CONFIG_DIR` temp dir mkdtemp'd BEFORE this spawn —
   * bwrap's `--tmpfs /tmp` would otherwise hide it on Linux). Merged with
   * (not a replacement for) the config file's own `adapterSpawn.extraWritePaths`.
   */
  extraWritePaths?: string[]
  /** Merged with the config file's own `adapterSpawn.extraReadPaths`. */
  extraReadPaths?: string[]
  /**
   * Host-declared filesystem zones (see `SandboxZones`). When present the
   * confinement is ALWAYS engaged — `mode` defaults to `"workspace"`
   * regardless of the workspace's config file, an explicit `"off"` is
   * refused, and the cwd's own `.agentproto/command-sandbox.json` extra
   * paths are ignored (the app being confined must not be able to widen its
   * own boundary from a file the boundary is meant to make read-only).
   */
  zones?: SandboxZones
  /**
   * Limit writes to the workspace, the granted write paths and the OS scratch
   * dirs (see `SandboxWriteScope`). Requires an effective mode of
   * `"workspace"` / `"strict"`: with `"off"` or no mode the spawn is REFUSED,
   * never silently run without the scope. Comes from the launch request only;
   * the config file is never consulted for it.
   */
  writeScope?: SandboxWriteScope
  /**
   * Paths (absolute or `~/…`) closed for read and write on top of everything
   * else, including the built-in toolchain reads. Requires an effective mode
   * of `"workspace"` / `"strict"` (refused otherwise, like `writeScope`).
   * Launch request only; the config file is never consulted for it.
   */
  unreadable?: string[]
  /** Adapter/arm identifier for the fail-closed error message. */
  label: string
  /** The child's PATH: tells which node it will run on (see
   *  `confined-node-paths.ts`). Defaults to this process's. */
  path?: string | undefined
}

function effectiveSpawnSandboxMode(
  opts: Pick<WrapAgentCliSpawnOptions, "mode" | "zones">,
  configured: SandboxMode | undefined,
): SandboxMode | undefined {
  return opts.zones ? (opts.mode ?? "workspace") : (opts.mode ?? configured)
}

/**
 * Will {@link wrapAgentCliSpawn} confine this spawn? Same mode resolution
 * (zones force it on; an explicit mode wins over the workspace config file),
 * so callers can prepare confinement-only state BEFORE the env is frozen —
 * e.g. an isolated adapter state home the sandbox would otherwise deny.
 */
export async function willConfineAgentCliSpawn(
  opts: Pick<WrapAgentCliSpawnOptions, "mode" | "zones" | "cwd">,
): Promise<boolean> {
  const cfg = await loadAdapterSpawnSandboxConfig(opts.cwd)
  const mode = effectiveSpawnSandboxMode(opts, cfg.mode)
  return mode !== undefined && mode !== "off"
}

/**
 * Wrap `[bin, ...args]` for confined execution, or return it unchanged when
 * unconfined. FAIL-CLOSED when a mode IS configured but no backend exists
 * for this platform — mirrors `command_execute`'s own fail-closed contract
 * in `@agentproto/runtime`'s `command-tools.ts`: an operator who explicitly
 * opted into confinement believing it's active, silently getting an
 * unconfined agent-cli child that can read `~/.ssh`, is strictly worse than
 * a clear error.
 *
 * Mode resolution order: `opts.mode` (explicit `agent_start.commandSandbox`)
 * wins outright; otherwise `.agentproto/command-sandbox.json`'s
 * `adapterSpawn.mode` (itself overridable by `ADAPTER_COMMAND_SANDBOX_MODE_ENV`)
 * applies. If BOTH resolve to `undefined` (no explicit call, no config file /
 * no `adapterSpawn` key), this stays SILENT and unconfined — unlike
 * `command_execute`'s per-call warning, which fires because `off` is what
 * ITS config loader always resolves an untouched workspace TO. Here
 * `undefined` specifically means "this axis was never engaged by anyone",
 * so warning would print on every single session spawn across the whole
 * fleet by default — a real behavior change, not the "default off,
 * unchanged behaviour" this option promises. A resolved `mode: "off"`
 * (explicit call OR an `adapterSpawn` config block that opted in and picked
 * unconfined) still gets the loud warning, matching `command_execute`'s
 * reasoning that a live "off" state shouldn't fade into background noise.
 *
 * With `opts.zones` (an app's session) the built-in toolchain defaults are left
 * out, and only the caller's paths are granted.
 *
 * Extra read/write paths (both the caller's `opts.extraReadPaths`/
 * `extraWritePaths` and the config file's `adapterSpawn.extraReadPaths`/
 * `extraWritePaths`) always merge in on top of the built-in toolchain
 * defaults (when they apply) whenever confinement is active, regardless of which side chose
 * the mode — they're workspace-level exceptions, not mode-selection.
 */
export async function wrapAgentCliSpawn(
  bin: string,
  args: string[],
  opts: WrapAgentCliSpawnOptions,
): Promise<[string, string[]]> {
  const cfg = await loadAdapterSpawnSandboxConfig(opts.cwd)
  const mode = effectiveSpawnSandboxMode(opts, cfg.mode)
  if ((opts.writeScope || opts.unreadable?.length) && (mode === undefined || mode === "off")) {
    throw new Error(
      `agent-cli '${opts.label}': commandSandboxWrites/commandSandboxUnreadable need ` +
        `an active commandSandbox mode ("workspace" or "strict"), but the ` +
        `effective mode is ${mode === undefined ? "unset (unconfined)" : '"off"'}. ` +
        `Refusing to spawn without the requested confinement.`,
    )
  }
  // Refused before any backend lookup: a malformed closure is refused on every host.
  const unreadable = opts.unreadable?.length ? resolveUnreadablePaths(opts.unreadable) : undefined
  if (mode === undefined) return [bin, args]
  if (mode === "off" && opts.zones) {
    throw new Error(
      `agent-cli '${opts.label}': filesystem zones (an app boundary) cannot be ` +
        `combined with commandSandbox "off" — the zones are only enforceable ` +
        `through the OS sandbox. Refusing to spawn.`,
    )
  }
  if (mode === "off") {
    console.error(
      `[agent-cli] ⚠ spawning '${opts.label}' UNCONFINED — no OS-level ` +
        `sandbox is active (commandSandbox mode is "off").`,
    )
    return [bin, args]
  }
  const backend = resolveCommandSandbox()
  if (!backend) {
    throw new Error(
      `agent-cli '${opts.label}': commandSandbox mode="${mode}" is configured ` +
        `but no sandbox backend is available on ${process.platform} (macOS ` +
        `needs sandbox-exec, Linux needs bwrap installed). Refusing to spawn ` +
        `unconfined — pass commandSandbox: "off" to explicitly accept ` +
        `unconfined execution, or install the missing backend.`,
    )
  }
  const fileCfg = opts.zones ? undefined : cfg
  const nodePaths = confinedNodeReadPaths({
    bin,
    args,
    path: opts.path ?? process.env.PATH,
    ...(opts.zones?.hidden ? { hidden: opts.zones.hidden } : {}),
  })
  // An app's session (`zones`) gets none of the operator's shared toolchain
  // and credential files: what it needs is granted by name.
  const shared = opts.zones === undefined
  // Closed as a hidden zone, which the grants by name below may re-open.
  const moved = opts.zones ? movedAgentprotoHome() : undefined
  const policy: SandboxPolicy = {
    workspace: opts.cwd,
    extraReadPaths: [
      ...(shared ? defaultToolchainReadPaths() : []),
      ...(fileCfg?.extraReadPaths ?? []),
      ...(opts.extraReadPaths ?? []),
      ...nodePaths,
    ],
    extraWritePaths: [
      ...(shared ? defaultToolchainWritePaths() : []),
      ...(fileCfg?.extraWritePaths ?? []),
      ...(opts.extraWritePaths ?? []),
    ],
    ...(opts.zones
      ? { zones: moved ? { ...opts.zones, hidden: [...(opts.zones.hidden ?? []), moved] } : opts.zones }
      : {}),
    ...(opts.writeScope ? { writeScope: opts.writeScope } : {}),
    ...(unreadable ? { unreadable } : {}),
    network: mode === "strict" || cfg.network === "deny" ? "deny" : "allow",
  }
  const wrapped = backend.wrap([backend.id === "bwrap" ? visibleBin(bin, nodePaths) : bin, ...args], policy)
  return [wrapped[0] ?? bin, wrapped.slice(1)]
}
