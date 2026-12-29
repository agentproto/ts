/**
 * Linux backend for `token-store.ts`.
 *
 * Two backends, chosen at runtime:
 * - `libsecret` through the `secret-tool` CLI (Secret Service over D-Bus),
 *   when a session bus / keyring daemon is available. This is the Linux
 *   equivalent of the macOS Keychain: OS-level encryption, unlocked with the
 *   login keyring.
 * - A 0600 JSON file under `~/.agentproto/keychain-file/` for headless hosts
 *   (servers, containers, CI) with no D-Bus session. Values are stored as-is
 *   in a file only the owner can read; a one-time notice on stderr says so.
 *
 * Nothing here ever logs a secret value.
 *
 * Injectable runners + home dir keep the tests hermetic: no real
 * `secret-tool`, no real keyring, no real `~/.agentproto`.
 */

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { promises as fs } from "node:fs"
import { scopedService } from "./home-scope.js"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)

/** One `secret-tool` invocation result. `input` is written to stdin (the
 *  `store` verb reads the secret from there). */
export interface SecretToolResult {
  stdout: string
  stderr?: string
}

/** Injectable dependencies for the Linux backend. */
export interface LinuxTokenDeps {
  /** Defaults to `~/`. */
  home?: string
  /** `secret-tool` runner; the real one spawns the CLI. A thrown error
   *  carries the CLI's `code` and `stderr`, like promisified `execFile`. */
  runSecretTool?: (args: string[], input?: string) => Promise<SecretToolResult>
  /** Sink for the one-time "plaintext file" notice; defaults to stderr. */
  notice?: (text: string) => void
  /** Force a backend instead of probing (a frozen backend for one write or
   *  delete); the probe never falls back silently when this is set. */
  backend?: LinuxSecretBackend
  signal?: AbortSignal
  timeoutMs?: number
  /** Read and existence checks: also look in the shared slot (see `KeychainCallOptions`). */
  sharedFallback?: boolean
}

/** Which backend a Linux host resolves to. */
export type LinuxSecretBackend = "libsecret" | "file"

/** The file-store root: `{home}/.agentproto/keychain-file/`. */
export function linuxFileDir(deps?: LinuxTokenDeps): string {
  const base = deps?.home
    ? join(deps.home, ".agentproto")
    : process.env.AGENTPROTO_HOME || join(homedir(), ".agentproto")
  return join(base, "keychain-file")
}

const FILE_HASH = (service: string, account: string): string =>
  createHash("sha256").update(`${service}\u0000${account}`).digest("hex").slice(0, 24)

/** The `.json` slot file for one `(service, account)` pair. */
export function linuxFile(service: string, account: string, deps?: LinuxTokenDeps): string {
  const svc = service.replace(/[^\dA-Za-z._-]/g, "_")
  const acct = account.replace(/[^\dA-Za-z._-]/g, "_")
  return join(linuxFileDir(deps), `${svc}__${acct}__${FILE_HASH(service, account)}.json`)
}

function runSecretTool(args: string[], input?: string, deps?: LinuxTokenDeps): Promise<SecretToolResult> {
  if (deps?.runSecretTool) return deps.runSecretTool(args, input)
  return new Promise((resolve, reject) => {
    const child = execFile(
      "secret-tool",
      args,
      { timeout: deps?.timeoutMs ?? 10_000, ...(deps?.signal ? { signal: deps.signal } : {}) },
      (err, stdout, stderr) => {
        if (err) {
          reject(Object.assign(err, { stderr }))
          return
        }
        resolve({ stdout, stderr })
      },
    )
    if (input !== undefined) {
      // A secret-tool that exits before consuming stdin closes the pipe on
      // us: swallow the EPIPE here (the exec callback still surfaces the real
      // failure) so it never becomes an unhandled error.
      child.stdin?.on("error", () => {})
      child.stdin?.end(input)
    }
  })
}

/** One-time notice per sink: a module flag for the real stderr, a WeakSet
 *  keyed by the injected sink so separate callers (tests) stay independent. */
let stderrNoticeShown = false
const noticedSinks = new WeakSet<(text: string) => void>()
function showPlaintextNotice(deps?: LinuxTokenDeps): void {
  if (deps?.notice) {
    if (noticedSinks.has(deps.notice)) return
    noticedSinks.add(deps.notice)
  } else {
    if (stderrNoticeShown) return
    stderrNoticeShown = true
  }
  const sink = deps?.notice ?? ((text: string) => process.stderr.write(text))
  sink(
    "agentproto auth: no Secret Service (D-Bus keyring) on this host — " +
      `secrets are stored in a 0600 file under ${linuxFileDir(deps)} without OS-level encryption.\n`,
  )
}

/** Probe whether `secret-tool` can reach a Secret Service. A lookup that
 *  exits 0 (found) or 1 with no stderr (service answered, no match) means
 *  libsecret is usable; a missing binary or a bus/daemon error means the
 *  headless file fallback. Never throws. */
export async function detectLinuxSecretBackend(
  deps?: LinuxTokenDeps,
): Promise<LinuxSecretBackend> {
  if (deps?.backend) return deps.backend
  try {
    await runSecretTool(["lookup", "service", "agentproto-probe"], undefined, deps)
    return "libsecret"
  } catch (err) {
    const e = err as { code?: number | string; stderr?: string }
    if (e.code === 1 && !String(e.stderr ?? "").trim()) return "libsecret"
    return "file"
  }
}

/** Read a token through libsecret; `undefined` on a miss or any failure
 *  (the same swallow shape the macOS backend has). */
async function readLibsecret(service: string, account: string, deps?: LinuxTokenDeps): Promise<string | undefined> {
  const own = scopedService(service)
  // Only with `sharedFallback`, a non-default home also reads the shared slot,
  // and only once its own slot is confirmed empty.
  const falls = own !== service && deps?.sharedFallback === true
  const found = await lookupLibsecret(own, account, deps, falls)
  return found !== undefined || !falls ? found : lookupLibsecret(service, account, deps)
}

async function lookupLibsecret(service: string, account: string, deps?: LinuxTokenDeps, strict = false): Promise<string | undefined> {
  try {
    const { stdout } = await runSecretTool(
      ["lookup", "service", service, "account", account],
      undefined,
      deps,
    )
    const t = stdout.replace(/\n$/, "")
    return t || undefined
  } catch (err) {
    const { code, stderr } = err as { code?: number | string; stderr?: string }
    // Exit 1 without a message is the service answering "no match".
    if (strict && !(code === 1 && !String(stderr ?? "").trim())) {
      throw new Error(`agentproto auth: cannot read this home's own entry in the Secret Service, so the shared one was not used: ${String(stderr ?? "").trim() || `exit ${code ?? "unknown"}`}`)
    }
    return undefined
  }
}

async function writeLibsecret(service: string, account: string, token: string, deps?: LinuxTokenDeps): Promise<void> {
  service = scopedService(service)
  await runSecretTool(
    ["store", "--label", `agentproto ${service}`, "service", service, "account", account],
    token,
    deps,
  )
}

async function deleteLibsecret(service: string, account: string, deps?: LinuxTokenDeps): Promise<boolean> {
  // `secret-tool clear` exits 0 even when nothing matched, but the contract
  // here (like the macOS/Windows backends) is "true only when an entry
  // existed" — so look it up first.
  service = scopedService(service)
  const existed = (await lookupLibsecret(service, account, deps)) !== undefined
  try {
    await runSecretTool(["clear", "service", service, "account", account], undefined, deps)
  } catch (err) {
    const { code, stderr } = err as { code?: number | string; stderr?: string }
    const detail = String(stderr ?? "").trim()
    if (code === 1 && !detail) return false // nothing matched
    throw new Error(`agentproto auth: cannot delete from the Secret Service: ${detail || `exit ${code ?? "unknown"}`}`)
  }
  return existed
}

/** Read one file-store slot; `undefined` on a miss. */
async function readFile(service: string, account: string, deps?: LinuxTokenDeps): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(linuxFile(service, account, deps), "utf8")
    const parsed = JSON.parse(raw) as { v?: unknown }
    return typeof parsed.v === "string" ? parsed.v : undefined
  } catch {
    return undefined
  }
}

/** Write one file-store slot: the directory is tightened to 0700 and a fresh
 *  temporary file is created with mode 0600 before the value is written, then
 *  renamed over the slot. Content is never written to a pre-existing file
 *  with looser permissions. */
async function writeFile(service: string, account: string, token: string, deps?: LinuxTokenDeps): Promise<void> {
  const file = linuxFile(service, account, deps)
  const dir = dirname(file)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await fs.chmod(dir, 0o700)
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  try {
    await fs.writeFile(temp, JSON.stringify({ v: token }), { encoding: "utf8", mode: 0o600, flag: "wx" })
    await fs.chmod(temp, 0o600)
    await fs.rename(temp, file)
  } catch (err) {
    await fs.unlink(temp).catch(() => undefined)
    throw err
  }
}

async function deleteFile(service: string, account: string, deps?: LinuxTokenDeps): Promise<boolean> {
  try {
    await fs.unlink(linuxFile(service, account, deps))
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false
    throw err
  }
}

/** Read a token on Linux: libsecret when available, else the 0600 file. */
export async function readLinuxToken(service: string, account: string, deps?: LinuxTokenDeps): Promise<string | undefined> {
  const backend = await detectLinuxSecretBackend(deps)
  if (backend === "libsecret") return readLibsecret(service, account, deps)
  return readFile(service, account, deps)
}

/** Whether an entry exists, without returning its value; a Secret Service or a
 *  file that cannot answer throws. */
export async function hasLinuxToken(service: string, account: string, deps?: LinuxTokenDeps): Promise<boolean> {
  if ((await detectLinuxSecretBackend(deps)) === "file") {
    try {
      await fs.access(linuxFile(service, account, deps))
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false
      throw err
    }
  }
  const own = scopedService(service)
  if (await hasLibsecret(own, account, deps)) return true
  return own === service || !deps?.sharedFallback ? false : hasLibsecret(service, account, deps)
}

async function hasLibsecret(service: string, account: string, deps?: LinuxTokenDeps): Promise<boolean> {
  try {
    await runSecretTool(["lookup", "service", service, "account", account], undefined, deps)
    return true
  } catch (err) {
    const { code, stderr } = err as { code?: number | string; stderr?: string }
    const detail = String(stderr ?? "").trim()
    if (code === 1 && !detail) return false
    throw new Error(`agentproto auth: cannot query the Secret Service: ${detail || `exit ${code ?? "unknown"}`}`)
  }
}

/** Write a token on Linux: libsecret when available, else the 0600 file
 *  (with the one-time plaintext notice). */
export async function writeLinuxToken(service: string, account: string, token: string, deps?: LinuxTokenDeps): Promise<void> {
  const backend = await detectLinuxSecretBackend(deps)
  if (backend === "libsecret") return writeLibsecret(service, account, token, deps)
  showPlaintextNotice(deps)
  return writeFile(service, account, token, deps)
}

/** Delete a token on Linux; true when an entry existed. */
export async function deleteLinuxToken(service: string, account: string, deps?: LinuxTokenDeps): Promise<boolean> {
  const backend = await detectLinuxSecretBackend(deps)
  if (backend === "libsecret") return deleteLibsecret(service, account, deps)
  return deleteFile(service, account, deps)
}

/** Whether the shared slot holds an entry this home's own slot does not
 *  (existence only). False in the default home and on the file fallback, which
 *  is per-directory already. */
export async function hasLinuxSharedOnly(service: string, account: string, deps?: LinuxTokenDeps): Promise<boolean> {
  if (scopedService(service) === service) return false
  if ((await detectLinuxSecretBackend(deps)) === "file") return false
  return !(await hasLibsecret(scopedService(service), account, deps)) && (await hasLibsecret(service, account, deps))
}
