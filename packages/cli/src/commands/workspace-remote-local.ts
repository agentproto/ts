/**
 * `agentproto workspace remote apply|verify|credential`: use a workspace's
 * registered remote and token in the LOCAL checkout too, not only in a sandbox.
 *
 *   apply       writes the checkout's `.git/config` so git reaches `origin` over
 *               https with the registered token, through `credential` below.
 *   credential  the git credential helper `apply` installs. It answers for the
 *               registered repository only: a push that ends up aimed at another
 *               repository gets no token, even when the token could write there.
 *   verify      asks the host, read-only, what the token can really write to and
 *               when it expires.
 *
 * The token stays in the OS key store: it is never written to git config, put
 * in a URL or argv, or printed (`credential` hands it to git on stdout, as the
 * helper protocol requires).
 */

import { execFile } from "node:child_process"
import { realpathSync } from "node:fs"
import { parseArgs } from "node:util"
import { KeychainStore, sharedSlotNote } from "@agentproto/auth"
import { normalizeOriginUrl, sshHostNameOf } from "@agentproto/runtime/maintain-repos"
import {
  findWorkspace,
  loadWorkspacesConfig,
  type WorkspaceEntry,
  type WorkspaceRemote,
} from "@agentproto/runtime/workspaces-config"

const SNAPSHOT_KEY = "agentproto.remoteApplySnapshot"
const BLOCK_SSH_COMMAND =
  'echo "ssh is disabled in this repository by agentproto workspace remote apply --block-ssh" >&2; false'
const GIT_TIMEOUT_MS = 10_000
const HTTP_TIMEOUT_MS = 15_000
const DEFAULT_WARN_DAYS = 14
const REPOS_PER_PAGE = 100
const MAX_REPO_PAGES = 3
const PROBE_CONCURRENCY = 8

class UsageError extends Error {}

/** Run a subcommand body, turning any error into one stderr line and exit 2. */
async function guarded(name: string, body: () => Promise<number>): Promise<number> {
  try {
    return await body()
  } catch (err) {
    process.stderr.write(
      `agentproto workspace remote ${name}: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 2
  }
}

async function requireRemote(slug: string | undefined): Promise<{ ws: WorkspaceEntry; remote: WorkspaceRemote }> {
  if (!slug) throw new UsageError("missing <slug>.")
  const ws = findWorkspace(await loadWorkspacesConfig(), slug)
  if (!ws) throw new UsageError(`no workspace named "${slug}".`)
  if (!ws.remote) {
    throw new UsageError(
      `workspace "${ws.slug}" has no remote. ` +
        `Fix: agentproto workspace remote set ${ws.slug} --url <https-url> --token-stdin`,
    )
  }
  return { ws, remote: ws.remote }
}

async function readToken(remote: WorkspaceRemote): Promise<string | undefined> {
  if (!remote.credentialRef) return undefined
  return (await new KeychainStore().read({ path: remote.credentialRef }))?.value
}

async function requireToken(slug: string, remote: WorkspaceRemote): Promise<string> {
  const token = await readToken(remote)
  if (!token) {
    const note = remote.credentialRef
      ? await sharedSlotNote({ path: remote.credentialRef }, "store the token again with the command below.")
      : ""
    throw new Error(
      `no stored token for workspace "${slug}".${note} ` +
        `Fix: agentproto workspace remote set ${slug} --url ${remote.url} --token-stdin`,
    )
  }
  return token
}

/** `owner/repo` of any git remote form (https, ssh://, scp-like), or undefined. */
export function repoPathOf(raw: string): string | undefined {
  const text = raw.trim()
  let path: string | undefined
  if (text.includes("://")) {
    try {
      path = new URL(text).pathname
    } catch {
      return undefined
    }
  } else {
    path = /^(?:[^@/\s]+@)?[^:/\s]+:(.+)$/.exec(text)?.[1]
  }
  return path?.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "") || undefined
}

/** Same host and `owner/repo`. An ssh origin may name its host through an alias:
 *  it matches as written or as `~/.ssh/config` resolves it. */
function isSameRepo(origin: string, remoteUrl: string): boolean {
  const wanted = normalizeOriginUrl(remoteUrl)
  return (
    wanted !== null &&
    (normalizeOriginUrl(origin) === wanted || normalizeOriginUrl(origin, sshHostNameOf) === wanted)
  )
}

// ── git config ──────────────────────────────────────────────────────────────

/** Git in `cwd`, without the GIT_* variables a hook or a parent git exports:
 *  an inherited GIT_DIR would point the write at another repository. */
function git(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")))
  return new Promise(resolve => {
    execFile("git", args, { cwd, env, timeout: GIT_TIMEOUT_MS }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof err.code === "number" ? err.code : -1
      resolve({ code, stdout, stderr })
    })
  })
}

async function getAll(cwd: string, key: string): Promise<string[]> {
  const res = await git(cwd, ["config", "--local", "-z", "--get-all", key])
  if (res.code === 1) return []
  if (res.code !== 0) throw new Error(`cannot read git config ${key}: ${res.stderr.trim()}`)
  return res.stdout.split("\0").slice(0, -1)
}

async function setAll(cwd: string, key: string, values: readonly string[]): Promise<void> {
  const cleared = await git(cwd, ["config", "--local", "--unset-all", key])
  // 5: the key was not set.
  if (cleared.code !== 0 && cleared.code !== 5) {
    throw new Error(`cannot write git config ${key}: ${cleared.stderr.trim()}`)
  }
  for (const value of values) {
    const res = await git(cwd, ["config", "--local", "--add", key, value])
    if (res.code !== 0) throw new Error(`cannot write git config ${key}: ${res.stderr.trim()}`)
  }
}

type GitSettings = Array<[key: string, values: string[]]>

/** The settings `apply` writes. The leading empty helper drops the inherited
 *  ones, so a broader machine-wide credential is never a fallback. */
function wantedSettings(slug: string, remote: WorkspaceRemote, blockSsh: boolean): GitSettings {
  const credential = `credential.${new URL(remote.url).origin}`
  return [
    [`${credential}.helper`, ["", `!agentproto workspace remote credential ${slug}`]],
    [`${credential}.useHttpPath`, ["true"]],
    ["remote.origin.url", [remote.url]],
    ["remote.origin.pushurl", []],
    ...(blockSsh ? ([["core.sshCommand", [BLOCK_SSH_COMMAND]]] satisfies GitSettings) : []),
  ]
}

function parseSnapshot(raw: string): GitSettings {
  const parsed: unknown = JSON.parse(raw)
  const valid =
    Array.isArray(parsed) &&
    parsed.every(
      (e): e is [string, string[]] =>
        Array.isArray(e) &&
        e.length === 2 &&
        typeof e[0] === "string" &&
        Array.isArray(e[1]) &&
        e[1].every(v => typeof v === "string"),
    )
  if (!valid) throw new Error(`${SNAPSHOT_KEY} in the git config is not readable; restore the settings by hand.`)
  return parsed
}

async function writeSettings(cwd: string, settings: GitSettings): Promise<void> {
  for (const [key, values] of settings) await setAll(cwd, key, values)
}

/** The checkout must be its own repository: in a subfolder of another one, git
 *  would silently rewrite the enclosing repository's `origin`. */
async function requireOwnCheckout(ws: WorkspaceEntry): Promise<void> {
  const top = await git(ws.path, ["rev-parse", "--show-toplevel"])
  if (top.code !== 0) throw new Error(`${ws.path} is not a git checkout.`)
  if (realpathSync(top.stdout.trim()) !== realpathSync(ws.path)) {
    throw new Error(`${ws.path} is inside another repository (${top.stdout.trim()}); nothing was changed.`)
  }
}

export function runRemoteApply(args: readonly string[]): Promise<number> {
  return guarded("apply", async () => {
    const { values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: {
        "block-ssh": { type: "boolean" },
        "dry-run": { type: "boolean" },
        revert: { type: "boolean" },
      },
    })
    if (values.revert && (values["dry-run"] || values["block-ssh"])) {
      throw new UsageError("--revert cannot be combined with --dry-run or --block-ssh.")
    }
    if (values.revert) return revertApply(positionals[0])

    const { ws, remote } = await requireRemote(positionals[0])
    await requireOwnCheckout(ws)
    const [origin] = await getAll(ws.path, "remote.origin.url")
    if (origin !== undefined && !isSameRepo(origin, remote.url)) {
      throw new Error(
        `origin of ${ws.path} is ${normalizeOriginUrl(origin) ?? "not a hosted repository"}, but the registered remote is ` +
          `${normalizeOriginUrl(remote.url)}; nothing was changed. Fix whichever is wrong first.`,
      )
    }
    await requireToken(ws.slug, remote)

    const previous = await getAll(ws.path, SNAPSHOT_KEY)
    const wanted = wantedSettings(ws.slug, remote, values["block-ssh"] === true)
    if (values["dry-run"]) {
      process.stdout.write(`${ws.path}: would set\n`)
      for (const [key, vals] of wanted) {
        process.stdout.write(`  ${key} = ${vals.length > 0 ? vals.map(v => v || '""').join(", ") : "(unset)"}\n`)
      }
      return 0
    }

    // A re-apply starts from the original settings, so --revert always goes
    // back to what was there before the first apply.
    if (previous[0] !== undefined) await writeSettings(ws.path, parseSnapshot(previous[0]))
    const before: GitSettings = []
    for (const [key] of wanted) before.push([key, await getAll(ws.path, key)])
    await setAll(ws.path, SNAPSHOT_KEY, [JSON.stringify(before)])
    try {
      await writeSettings(ws.path, wanted)
    } catch (err) {
      await writeSettings(ws.path, before)
      await setAll(ws.path, SNAPSHOT_KEY, [])
      throw err
    }
    process.stdout.write(
      `✓ ${ws.slug}: git in ${ws.path} (and its worktrees) now uses ${remote.url} with the stored token\n` +
        `  check   agentproto workspace remote verify ${ws.slug}\n` +
        `  undo    agentproto workspace remote apply ${ws.slug} --revert\n`,
    )
    return 0
  })
}

async function revertApply(slug: string | undefined): Promise<number> {
  if (!slug) throw new UsageError("missing <slug>.")
  const ws = findWorkspace(await loadWorkspacesConfig(), slug)
  if (!ws) throw new UsageError(`no workspace named "${slug}".`)
  await requireOwnCheckout(ws)
  const [snapshot] = await getAll(ws.path, SNAPSHOT_KEY)
  if (snapshot === undefined) {
    process.stdout.write(`${ws.slug}: nothing to undo.\n`)
    return 0
  }
  await writeSettings(ws.path, parseSnapshot(snapshot))
  await setAll(ws.path, SNAPSHOT_KEY, [])
  process.stdout.write(`✓ ${ws.slug}: previous git settings restored\n`)
  return 0
}

// ── credential helper ───────────────────────────────────────────────────────

/** Whether a `git credential` request is for the registered repository. Git LFS
 *  asks with `<repo>/info/lfs` appended. */
export function credentialRequestMatches(input: string, remoteUrl: string): boolean {
  const fields = new Map(
    input
      .split("\n")
      .filter(line => line.includes("="))
      .map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
  )
  const remote = new URL(remoteUrl)
  const path = (fields.get("path") ?? "").replace(/\/+$/, "").replace(/\/info\/lfs$/, "")
  return (
    fields.get("protocol") === "https" &&
    fields.get("host") === remote.host &&
    repoPathOf(`https://${remote.host}/${path}`) === repoPathOf(remoteUrl)
  )
}

export function runRemoteCredential(
  args: readonly string[],
  stdin: AsyncIterable<Buffer | string> = process.stdin,
): Promise<number> {
  return guarded("credential", async () => {
    const [slug, operation] = args
    // `store` and `erase` are ignored: git must not rewrite the stored token.
    if (operation !== "get") return 0
    const chunks: string[] = []
    for await (const chunk of stdin) chunks.push(chunk.toString())
    const { ws, remote } = await requireRemote(slug)
    if (!credentialRequestMatches(chunks.join(""), remote.url)) {
      process.stderr.write(
        `agentproto: this checkout may only authenticate to ${remote.url}; no credential given for another repository.\n`,
      )
      process.stdout.write("quit=1\n")
      return 0
    }
    const token = await requireToken(ws.slug, remote)
    process.stdout.write(`username=x-access-token\npassword=${token}\n`)
    return 0
  })
}

// ── verify ──────────────────────────────────────────────────────────────────

type WriteAccess = "yes" | "no" | "unknown"

export interface RemoteVerifyReport {
  slug: string
  url: string
  /** Write access to the registered repository. */
  write: WriteAccess
  /** ISO 8601, null when the host reports none. */
  expiresAt: string | null
  daysLeft: number | null
  /** Other repositories the token can write to; null when they were not listed (host other than github.com, no token). */
  otherWritable: string[] | null
  /** Some repositories could not be checked, so `otherWritable` may be incomplete. */
  incomplete: boolean
  problems: string[]
  ok: boolean
}

/** Ask the host for a push handshake without pushing: same answer as
 *  `git push --dry-run`, and nothing is sent. */
async function probeWrite(url: string, token: string): Promise<WriteAccess> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/info/refs?service=git-receive-pack`, {
      headers: { Authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` },
      redirect: "manual",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })
    await res.body?.cancel()
    if (res.status === 200) return "yes"
    return [401, 403, 404].includes(res.status) ? "no" : "unknown"
  } catch {
    return "unknown"
  }
}

function githubGet(path: string, token: string): Promise<Response> {
  return fetch(`https://api.github.com${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "agentproto-cli",
    },
    redirect: "manual",
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
}

/** GitHub sends `2027-01-11 21:03:26 UTC`. */
function parseGithubExpiry(raw: string | null): Date | null {
  if (!raw) return null
  const date = new Date(raw.trim().replace(" UTC", "Z").replace(" ", "T"))
  return Number.isNaN(date.getTime()) ? null : date
}

async function listGithubRepos(token: string): Promise<{ names: string[]; complete: boolean }> {
  const names: string[] = []
  for (let page = 1; page <= MAX_REPO_PAGES; page++) {
    const res = await githubGet(`/user/repos?per_page=${REPOS_PER_PAGE}&page=${page}`, token)
    if (!res.ok) return { names, complete: false }
    const body: unknown = await res.json()
    if (!Array.isArray(body)) return { names, complete: false }
    for (const repo of body) if (typeof repo?.full_name === "string") names.push(repo.full_name)
    if (body.length < REPOS_PER_PAGE) return { names, complete: true }
  }
  return { names, complete: false }
}

async function verifyRemote(
  slug: string,
  remote: WorkspaceRemote,
  token: string | undefined,
  warnDays: number,
): Promise<RemoteVerifyReport> {
  const problems: string[] = []
  if (!token) {
    return {
      slug,
      url: remote.url,
      write: "unknown",
      expiresAt: null,
      daysLeft: null,
      otherWritable: null,
      incomplete: true,
      problems: ["no token is stored for this workspace"],
      ok: false,
    }
  }
  const write = await probeWrite(remote.url, token)
  if (write === "no") problems.push("the token cannot write to the registered repository (wrong scope, expired or revoked)")
  if (write === "unknown") problems.push("could not check write access to the registered repository")

  let expiresAt: Date | null = null
  let otherWritable: string[] | null = null
  let incomplete = false
  if (new URL(remote.url).hostname === "github.com") {
    try {
      const user = await githubGet("/user", token)
      expiresAt = parseGithubExpiry(user.headers.get("github-authentication-token-expiration"))
      await user.body?.cancel()
      const repos = await listGithubRepos(token)
      incomplete = !repos.complete
      const own = repoPathOf(remote.url)?.toLowerCase()
      const others = repos.names.filter(name => name.toLowerCase() !== own)
      otherWritable = []
      for (let i = 0; i < others.length; i += PROBE_CONCURRENCY) {
        const batch = others.slice(i, i + PROBE_CONCURRENCY)
        const access = await Promise.all(batch.map(name => probeWrite(`https://github.com/${name}.git`, token)))
        otherWritable.push(...batch.filter((_, j) => access[j] === "yes"))
        if (access.includes("unknown")) incomplete = true
      }
    } catch {
      incomplete = true
    }
    if (otherWritable?.length) problems.push(`the token can also write to: ${otherWritable.join(", ")}`)
    if (incomplete) problems.push("not every repository the token reaches could be checked")
  }

  const daysLeft = expiresAt ? Math.floor((expiresAt.getTime() - Date.now()) / 86_400_000) : null
  if (daysLeft !== null && daysLeft < 0) problems.push("the token has expired")
  else if (daysLeft !== null && daysLeft <= warnDays) problems.push(`the token expires in ${daysLeft} day(s)`)

  return {
    slug,
    url: remote.url,
    write,
    expiresAt: expiresAt?.toISOString() ?? null,
    daysLeft,
    otherWritable,
    incomplete,
    problems,
    ok: problems.length === 0,
  }
}

export function runRemoteVerify(args: readonly string[]): Promise<number> {
  return guarded("verify", async () => {
    const { values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: { json: { type: "boolean" }, "warn-days": { type: "string" } },
    })
    const warnDays = values["warn-days"] === undefined ? DEFAULT_WARN_DAYS : Number(values["warn-days"])
    if (!Number.isInteger(warnDays) || warnDays < 0) throw new UsageError("--warn-days must be a whole number of days.")
    const { ws, remote } = await requireRemote(positionals[0])
    const report = await verifyRemote(ws.slug, remote, await readToken(remote), warnDays)
    if (values.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n")
      return report.ok ? 0 : 1
    }
    const others =
      report.otherWritable === null
        ? "not checked"
        : report.otherWritable.join(", ") || "none found"
    process.stdout.write(
      `${report.slug}  ${report.url}\n` +
        `  write        ${report.write}\n` +
        `  other repos  ${others}\n` +
        `  expires      ${report.expiresAt ? `${report.expiresAt.slice(0, 10)} (${report.daysLeft} days)` : "not reported by the host"}\n` +
        report.problems.map(p => `✗ ${p}\n`).join("") +
        (report.ok ? "✓ ok\n" : ""),
    )
    return report.ok ? 0 : 1
  })
}
