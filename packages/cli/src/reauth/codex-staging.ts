/**
 * A Codex login made in a directory of its own, put in place once checked.
 *
 * `codex login --device-auth` deletes the stored `auth.json` as soon as it
 * starts, before anyone approved anything: run in the real Codex home, a login
 * that is cancelled, refused or never answered would cost the existing one. So
 * it runs in a fresh owner-only directory inside that home (same disk, for an
 * atomic rename), and the result moves over the old login only when it is good.
 */

import { randomUUID } from "node:crypto"
import { chmod, link, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import { codexAuthFilePath, LoginOperationError, parseCodexLoginDocument, resolveCodexHome, type ReauthTarget, type StagedLogin } from "@agentproto/auth"

const PREFIX = ".agentproto-login-"
/** Longer than any login: what is older was left by a process that died. */
const STALE_MS = 60 * 60_000

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code

/** Something is at `path`, readable or not. Only a certain absence is `false`. */
async function present(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (err) {
    if (codeOf(err) === "ENOENT") return false
    throw err
  }
}

/**
 * `<home>/auth.json`, undefined only when there is no such file. Anything else
 * throws, without the file's content: a login that cannot be read is not a
 * missing one.
 */
export async function readCodexAuthFile(home: string): Promise<string | undefined> {
  const path = codexAuthFilePath(home)
  if (!(await present(path))) return undefined
  try {
    return await readFile(path, "utf8")
  } catch (err) {
    throw new Error(`${path} exists but cannot be read (${codeOf(err) ?? "unknown error"})`)
  }
}

async function readConfig(home: string): Promise<string> {
  try {
    return await readFile(join(home, "config.toml"), "utf8")
  } catch (err) {
    if (codeOf(err) === "ENOENT") return ""
    throw new LoginOperationError("headless_unsupported", `the Codex config.toml in ${home} cannot be read (${codeOf(err) ?? "unknown error"})`)
  }
}

function refuseOtherStore(config: string): void {
  const store = /^\s*["']?cli_auth_credentials_store["']?\s*=\s*["']([^"']*)["']/m.exec(config)?.[1]
  if (store !== undefined && store !== "file") {
    throw new LoginOperationError(
      "headless_unsupported",
      `Codex keeps its login outside auth.json here (cli_auth_credentials_store = "${store}"), which agentproto cannot check or replace. ` +
        "Run `codex login` yourself in a terminal on this machine. It may drop the current login as soon as it starts.",
    )
  }
}

/** Codex deletes a login for a workspace its own config does not allow. */
function refuseOtherWorkspace(config: string, accountId: string | undefined): void {
  const allowed = /^\s*["']?forced_chatgpt_workspace_id["']?\s*=\s*(\[[^\]]*\]|"[^"]*"|'[^']*')/m.exec(config)?.[1]
  if (allowed === undefined) return
  const ids = [...allowed.matchAll(/["']([^"']+)["']/g)].map(m => m[1])
  if (ids.length > 0 && !ids.includes(accountId)) {
    throw new LoginOperationError("invalid_target", "the login is for a workspace that forced_chatgpt_workspace_id in this Codex config.toml does not allow")
  }
}

async function removeStale(home: string): Promise<void> {
  for (const name of await readdir(home)) {
    if (!name.startsWith(PREFIX)) continue
    const dir = join(home, name)
    const info = await lstat(dir).catch(() => undefined)
    if (info?.isDirectory() && Date.now() - info.mtimeMs > STALE_MS) await rm(dir, { recursive: true, force: true })
  }
}

/** `home`: where the login must end up. */
export async function stageCodexLogin(target: ReauthTarget, home = homeOf(target)): Promise<StagedLogin> {
  await mkdir(home, { recursive: true, mode: 0o700 })
  const config = await readConfig(home)
  refuseOtherStore(config)
  await removeStale(home)
  const dir = join(home, `${PREFIX}${randomUUID()}`)
  await mkdir(dir, { mode: 0o700 })
  const staged = codexAuthFilePath(dir)
  return {
    target: { ...target, codexHome: dir, ...(target.profile ? { profile: { ...target.profile, codexHome: dir } } : {}) },
    env: { CODEX_HOME: dir },
    async install({ replace }) {
      const place = codexAuthFilePath(home)
      refuseOtherWorkspace(config, parseCodexLoginDocument(await readFile(staged, "utf8"))?.accountId)
      await chmod(staged, 0o600)
      if (replace) {
        // Through a symlinked auth.json, the file it points at is the login.
        await rename(staged, await realpath(place).catch(() => place))
      } else {
        // Unlike a rename, fails when a login appeared there meanwhile.
        await link(staged, place).catch(err => {
          if (codeOf(err) !== "EEXIST") throw err
          throw new LoginOperationError("login_exists", "another login was stored there meanwhile")
        })
      }
      const mode = (await stat(home)).mode & 0o777
      return process.platform !== "win32" && (mode & 0o077) !== 0
        ? [`${home} is open to other users of this machine (mode ${mode.toString(8)}): chmod 700 closes it`]
        : []
    },
    discard: () => rm(dir, { recursive: true, force: true }),
  }
}

function homeOf(target: ReauthTarget): string {
  return resolveCodexHome(target.profile ? target.profile.codexHome : target.codexHome)
}
