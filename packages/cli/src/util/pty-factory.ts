/**
 * Shared PTY factory loader.
 *
 * `node-pty` is an optional native dep — when present, the factory
 * returns a function that spawns child processes under a real PTY
 * (so ANSI escapes, alt-screen apps, key bindings and resize all
 * work). When absent, returns null and callers degrade to
 * `child_process.spawn` (no PTY).
 *
 * Two consumers today:
 *  - `createTunnelServer` (packages/acp/src/tunnel/server.ts) — cloud-
 *    dispatched spawns over the tunnel use this factory when the
 *    spawn frame requests `pty: true`.
 *  - `createGateway` (packages/runtime/src/index.ts) — local
 *    `POST /sessions/terminal` route + MCP `terminal_start`
 *    tool use this factory to register PTY-backed sessions in the
 *    daemon's registry.
 *
 * Both consumers agree on the same minimal `PtyProcess` shape
 * (defined in `@agentproto/acp/tunnel`); the function we return here
 * satisfies both their `spawnPty` option types structurally.
 */

import type { PtyProcess } from "@agentproto/acp/tunnel"
import { accessSync, chmodSync, constants as fsConstants, existsSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"

export interface PtyFactoryOptions {
  command: string
  args: string[]
  cwd?: string
  env?: Record<string, string>
  cols: number
  rows: number
}

/** `PtyProcess` whose `resize` also takes the pixel size of the window.
 *  node-pty fills `ws_xpixel`/`ws_ypixel` from it from 1.2 on; older
 *  versions ignore the extra argument and leave them at 0. */
export type PixelAwarePtyProcess = PtyProcess & {
  resize(cols: number, rows: number, pixelSize?: { width: number; height: number }): void
}

export type PtyFactory = (opts: PtyFactoryOptions) => PixelAwarePtyProcess

/** Minimal node-pty `IPty` surface the wrapper below depends on. Structural
 *  so tests can drive a fake without loading the native module. */
export interface NodePtyProcess {
  readonly pid: number
  write(data: string): void
  resize(cols: number, rows: number, pixelSize?: { width: number; height: number }): void
  kill(signal?: string): void
  onData(handler: (data: string) => void): void
  onExit(handler: (event: { exitCode: number; signal?: number }) => void): void
}

export interface WrapNodePtyOptions {
  /** Defaults to `process.platform`; injectable for tests. */
  platform?: NodeJS.Platform
  /** Defaults to `console.warn`; reports a failed exit-time console cleanup. */
  log?: (message: string) => void
}

/** Adapt a raw node-pty process to the shared `PtyProcess` surface.
 *
 * Windows needs two guards around node-pty 1.1.0:
 *  - `WindowsTerminal.kill(signal)` throws `Signals not supported on windows.`
 *    BEFORE `_close()`/`_agent.kill()` (lib/windowsTerminal.js:147-155), so
 *    forwarding SIGTERM left the ConPTY/conhost open. Stop Windows PTYs
 *    without a signal, ignore signal arguments, and make stop idempotent.
 *  - A normal process exit never releases the console: `_$onProcessExit` only
 *    flushes and destroys the sockets (`_cleanUpProcess`, windowsPtyAgent.js:
 *    221-246), never calling the native ConPTY kill. Stop once from `onExit`
 *    too.
 *
 * Linux and macOS keep forwarding every signal call unchanged. */
export function wrapNodePtyProcess(
  pty: NodePtyProcess,
  opts: WrapNodePtyOptions = {},
): PixelAwarePtyProcess {
  const isWindows = (opts.platform ?? process.platform) === "win32"
  const log = opts.log ?? ((message: string) => console.warn(message))
  let windowsStopped = false
  let windowsStopping = false

  const stopWindows = (): void => {
    if (windowsStopped || windowsStopping) return
    windowsStopping = true
    try {
      pty.kill()
      windowsStopped = true
    } finally {
      windowsStopping = false
    }
  }

  if (isWindows) {
    pty.onExit(() => {
      try {
        stopWindows()
      } catch (err) {
        log(
          `[pty-factory] failed to release the Windows PTY console after exit: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        )
      }
    })
  }

  return {
    get pid() {
      return pty.pid
    },
    write(data: string) {
      pty.write(data)
    },
    resize(cols: number, rows: number, pixelSize?: { width: number; height: number }) {
      if (pixelSize) pty.resize(cols, rows, pixelSize)
      else pty.resize(cols, rows)
    },
    kill(signal?: string) {
      if (isWindows) {
        stopWindows()
        return
      }
      pty.kill(signal)
    },
    onData(handler: (data: string) => void) {
      pty.onData(handler)
    },
    onExit(handler: (event: { exitCode: number; signal?: number }) => void) {
      pty.onExit(handler)
    },
  }
}

// ── node-pty spawn-helper self-heal ────────────────────────────────────
//
// node-pty ships a tiny `spawn-helper` binary that it `posix_spawn`s on
// macOS/Linux to set the controlling tty before exec'ing the target. If that
// helper isn't executable, EVERY spawn fails with the opaque `posix_spawnp
// failed.` — regardless of the target binary, cwd, fds, or env, which is what
// makes it so hard to diagnose. pnpm's content-addressable store has been
// observed extracting/hard-linking the prebuilt helper without preserving
// mode 0755 (macOS/APFS), leaving a 0644 helper that breaks every PTY spawn.

/** The on-disk locations node-pty's `spawn-helper` can live at, relative to
 *  node-pty's own package dir: a 1.x install ships prebuilds per
 *  platform+arch; a source/`node-gyp` build lands it under build/Release. */
export function spawnHelperCandidates(nodePtyDir: string): string[] {
  return [
    join(nodePtyDir, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
    join(nodePtyDir, "build", "Release", "spawn-helper"),
  ]
}

function isExecutable(p: string): boolean {
  try {
    accessSync(p, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Best-effort self-heal: restore the exec bit on node-pty's own
 *  `spawn-helper` when a package manager has dropped it. chmod-ing our OWN
 *  dependency's OWN binary is safe and idempotent — it only ever adds back
 *  the 0755 the prebuild is meant to ship with. Returns the paths it actually
 *  repaired (for logging and tests); missing or already-executable helpers
 *  are left untouched. */
export function ensureSpawnHelperExecutable(
  nodePtyDir: string,
  log: (message: string) => void = () => {},
): string[] {
  const repaired: string[] = []
  for (const helper of spawnHelperCandidates(nodePtyDir)) {
    if (!existsSync(helper) || isExecutable(helper)) continue
    try {
      chmodSync(helper, 0o755)
      repaired.push(helper)
      log(`[pty-factory] restored +x on non-executable node-pty spawn-helper: ${helper}`)
    } catch (err) {
      log(
        `[pty-factory] node-pty spawn-helper ${helper} is not executable and could not be ` +
          `repaired (${err instanceof Error ? err.message : String(err)}); PTY spawns will fail`,
      )
    }
  }
  return repaired
}

/** Rewrite node-pty's opaque spawn failure into a one-step-diagnosable
 *  message. A bare `posix_spawnp failed.` names neither errno nor cause; when
 *  the prebuilt spawn-helper is the culprit (missing or non-executable) we
 *  name the exact path + fix, and we always attach the command + cwd. */
export function describeSpawnFailure(
  raw: unknown,
  ctx: { command: string; cwd?: string; nodePtyDir: string | null },
): string {
  const rawMessage = raw instanceof Error ? raw.message : String(raw)
  let hint = ""
  if (/posix_spawn/i.test(rawMessage) && ctx.nodePtyDir) {
    const candidates = spawnHelperCandidates(ctx.nodePtyDir)
    for (const helper of candidates) {
      if (existsSync(helper) && !isExecutable(helper)) {
        hint =
          ` — node-pty's spawn-helper at ${helper} is not executable; ` +
          `run \`chmod +x "${helper}"\` (pnpm can drop the exec bit on prebuilt binaries)`
        break
      }
    }
    if (!hint && !candidates.some(helper => existsSync(helper))) {
      hint = ` — node-pty's spawn-helper is missing (expected at ${candidates.join(" or ")})`
    }
  }
  const where = ctx.cwd ? ` (cwd ${ctx.cwd})` : ""
  return `node-pty failed to spawn \`${ctx.command}\`${where}: ${rawMessage}${hint}`
}

/** Resolve node-pty's installed package directory, or null when it can't be
 *  located — in which case the self-heal + helper-aware diagnostics above are
 *  skipped (the raw error still surfaces, just without the helper hint). */
function resolveNodePtyDir(): string | null {
  try {
    const require = createRequire(import.meta.url)
    return dirname(require.resolve("node-pty/package.json"))
  } catch {
    return null
  }
}

export type NodePtyLoadFailure = { state: "not_installed" | "broken"; error: string }
export type NodePtyStatus = { state: "ok" } | NodePtyLoadFailure
export type NodePtyLoadResult = { state: "ok"; factory: PtyFactory } | NodePtyLoadFailure

export function describeNodePtyLoadFailure(failure: NodePtyLoadFailure): string {
  return failure.state === "not_installed"
    ? "node-pty not installed"
    : `node-pty failed to load: ${failure.error}`
}

export async function loadNodePtyFactory(
  log: (message: string) => void = message => console.warn(message),
  importNodePty: () => Promise<unknown> = () => import("node-pty"),
): Promise<NodePtyLoadResult> {
  try {
    const nodePtyMod = await importNodePty() as Partial<typeof import("node-pty")> & {
      default?: Partial<typeof import("node-pty")>
    }
    // node-pty is CJS — `import()` wraps the module under `.default` in ESM.
    const spawn = (nodePtyMod?.default ?? nodePtyMod)?.spawn
    if (typeof spawn !== "function") {
      throw new Error("node-pty does not export a callable spawn function")
    }
    const nodePtyDir = resolveNodePtyDir()
    // Restore the exec bit up front, once, so the very first PTY spawn doesn't
    // hit the opaque `posix_spawnp failed.` a stripped helper would cause.
    if (nodePtyDir) ensureSpawnHelperExecutable(nodePtyDir, log)
    const factory: PtyFactory = opts => {
      let pty
      try {
        pty = spawn(opts.command, opts.args, {
          name: "xterm-256color",
          cols: opts.cols,
          rows: opts.rows,
          cwd: opts.cwd,
          env: {
            ...(process.env as Record<string, string>),
            ...(opts.env ?? {}),
          },
        })
      } catch (err) {
        // node-pty throws a bare `posix_spawnp failed.` with no errno/cause;
        // enrich it so the operator surfaces (POST /sessions/terminal,
        // MCP terminal_start) can point straight at the fix.
        throw new Error(
          describeSpawnFailure(err, { command: opts.command, cwd: opts.cwd, nodePtyDir }),
        )
      }
      return wrapNodePtyProcess(pty, { log })
    }
    return { state: "ok", factory }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    // A missing binding or transitive dependency is a broken installation.
    const state = (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") &&
      /^Cannot find (?:package|module) ['"]node-pty['"]/.test(error)
      ? "not_installed"
      : "broken"
    log(`[pty-factory] node-pty ${state === "not_installed" ? "not installed" : "failed to load"}: ${error}`)
    return { state, error }
  }
}
