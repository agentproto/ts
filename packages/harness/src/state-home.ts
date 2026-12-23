/**
 * Isolated adapter state home for OS-confined spawns.
 *
 * Some CLIs keep mutable runtime state in a home directory under `$HOME`
 * (codex: `~/.codex` — a sqlite state db, `tmp/arg0` PATH aliases, session
 * rollouts). The OS sandbox denies `$HOME` outright, so a confined spawn of
 * such a CLI dies at startup ("failed to initialize sqlite state runtime").
 *
 * Granting the REAL home writable would let a confined agent rewrite the
 * operator's own config (codex `config.toml`: MCP servers, sandbox mode) for
 * every later, unconfined run, and read every other session's transcripts.
 * Instead the confined spawn gets its own home — the per-session-lineage
 * `configDir` when the host keys one (so native resume finds its rollouts
 * after a respawn), else a throwaway temp dir — pointed at by the CLI's home
 * env var. Only the files the definition lists in `share` (the login file)
 * are symlinked back to the real home, and only those exact files are
 * granted through the sandbox, so a token refresh written through the link
 * lands in the operator's real login rather than a diverging copy.
 *
 * `isolate: "always"` applies the same mechanism to every spawn, confined or
 * not, for a CLI that treats its home as a process boundary. Hermes 1.x runs
 * its agents in one background gateway per `HERMES_HOME`, started with the env
 * of whichever client came first, so a shared home hands one session's system
 * prompt and API key to the next.
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import type { AgentCliStateHome } from "./types.js"

export interface IsolatedStateHome {
  /** The per-spawn home the CLI's `env` var now points at. */
  dir: string
  /** The host gave no `configDir`: a throwaway dir nothing can resume from. */
  temporary: boolean
  /** Env the CLI needs on top (from the declaration's `prepare`). */
  env: Record<string, string>
  /** Read+write grants for the sandbox: the home itself + each shared entry's real path. */
  writePaths: string[]
  /** Read-only grants: each `shareReadOnly` entry's real path + `prepare`'s. */
  readPaths: string[]
}

/** The operator's real home for this CLI: the ambient env override, else `~/<defaultDir>`. */
export function realStateHome(stateHome: AgentCliStateHome, env: Record<string, string | undefined>): string {
  const fromEnv = env[stateHome.env]
  if (fromEnv && isAbsolute(fromEnv)) return fromEnv
  return resolve(homedir(), stateHome.defaultDir)
}

/** Remove a link or regular file at `p`. False when a real directory is there. */
function clearEntry(p: string): boolean {
  let st
  try {
    st = lstatSync(p)
  } catch {
    return true
  }
  if (st.isDirectory()) return false
  unlinkSync(p)
  return true
}

/**
 * Link `link` to `target`. Windows refuses file symlinks without a privilege,
 * so directories use a junction there and a refused file link becomes a copy.
 */
export function linkEntry(target: string, link: string): void {
  if (process.platform !== "win32") {
    symlinkSync(target, link)
    return
  }
  const isDir = statSync(target).isDirectory()
  try {
    symlinkSync(target, link, isDir ? "junction" : "file")
  } catch (err) {
    if (isDir) throw err
    copyFileSync(target, link)
  }
}

/** Latest spawn of this process on each host-given home. */
const homeClaims = new Map<string, symbol>()

/** Take a home over for a new spawn. `isLatest` turns false once another spawn
 *  claimed the same home: the earlier one must no longer release it. */
export function claimStateHome(dir: string): { isLatest: () => boolean } {
  const key = resolve(dir)
  const claim = Symbol(key)
  homeClaims.set(key, claim)
  return { isLatest: () => homeClaims.get(key) === claim }
}

export async function prepareIsolatedStateHome(
  stateHome: AgentCliStateHome,
  opts: { configDir?: string; env: Record<string, string>; pinnedEnv?: ReadonlySet<string> },
): Promise<IsolatedStateHome> {
  const real = realStateHome(stateHome, opts.env)
  const temporary = !opts.configDir
  let dir: string
  if (opts.configDir) {
    dir = opts.configDir
    mkdirSync(dir, { recursive: true })
    // The home of an earlier spawn of this session: whatever that spawn left
    // running there holds its env and its files.
    await stateHome.release?.(dir)
  } else {
    dir = mkdtempSync(join(tmpdir(), `agentproto-${stateHome.env.toLowerCase()}-`))
  }
  // It may hold a derived config with inline credentials.
  chmodSync(dir, 0o700)
  const writePaths = [dir]
  const readPaths: string[] = []
  const share = (names: readonly string[] | undefined, grants: string[]): void => {
    for (const name of names ?? []) {
      const target = join(real, name)
      const link = join(dir, name)
      // Re-assert every spawn: a reused lineage dir may hold a stale link, or a
      // regular file the CLI wrote while the real one was absent. A directory
      // it made meanwhile holds this session's own state: keep it.
      if (!clearEntry(link)) continue
      if (!existsSync(target)) continue
      linkEntry(target, link)
      // The sandbox checks the resolved path, so grant the real one.
      grants.push(realpathSync(target))
    }
  }
  share(stateHome.share, writePaths)
  share(stateHome.shareReadOnly, readPaths)
  for (const [name, content] of Object.entries(stateHome.seed ?? {})) {
    const file = join(dir, name)
    // Unlink first so a link left in a reused dir is never written through
    // into the real home.
    clearEntry(file)
    writeFileSync(file, content)
  }
  let prepared
  try {
    prepared = await stateHome.prepare?.({
      dir,
      realHome: real,
      env: opts.env,
      pinnedEnv: opts.pinnedEnv ?? new Set(),
    })
  } catch (err) {
    if (temporary) rmSync(dir, { recursive: true, force: true })
    throw err
  }
  readPaths.push(...(prepared?.readPaths ?? []))
  return { dir, temporary, env: prepared?.env ?? {}, writePaths, readPaths }
}

/** Subdir of the session `configDir` holding a login-less data home. */
export const CREDENTIAL_DATA_SUBDIR = "auth-data"

/**
 * The empty data home a credential-injecting spawn runs in (see
 * `AgentCliDefinition.credentialDataHome`): `<configDir>/auth-data` when the
 * host keys a per-session dir (so native resume finds its rows after a
 * respawn), else a throwaway temp dir.
 */
export function isolatedCredentialDataHome(configDir?: string): string {
  const dir = configDir
    ? join(configDir, CREDENTIAL_DATA_SUBDIR)
    : mkdtempSync(join(tmpdir(), "agentproto-data-"))
  mkdirSync(dir, { recursive: true })
  return dir
}
