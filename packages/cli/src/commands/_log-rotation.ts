/**
 * Daemon log rotation — keep `~/.agentproto/daemon.log` bounded without
 * renaming it out from under the service manager.
 *
 * The OS owns the log descriptor (launchd's StandardOutPath, the Linux
 * systemd unit's `append:` redirect, the Windows launcher's
 * `>> daemon.log 2>&1`). Renaming `daemon.log` would leave that open
 * descriptor appending to the renamed inode while the new path stayed empty
 * until the next restart. So rotation copies the live file to
 * `daemon.log.1`, shifts older generations (`.1`→`.2`, `.2`→`.3`), and then
 * truncates `daemon.log` IN PLACE to zero. Append-mode descriptors (macOS
 * launchd and Linux systemd) keep writing at the new end (offset 0).
 *
 * Only when fd 1 is a regular file and is the same inode as `path`: a
 * terminal, a pipe, or a different redirected file is left alone.
 *
 * Accepted risk: a child process that inherited the descriptor and writes
 * between the copy and the truncate loses those few lines, at most once per
 * rotation. The first rotation on an oversized legacy log copies the whole
 * file at boot — under a second on an SSD, and only once.
 */
import { fstat, promises as fsp, type Stats } from "node:fs"
import { promisify } from "node:util"

/** Default rotation threshold: 20 MiB. With keep=3, disk use tops out at 80 MiB. */
export const DEFAULT_LOG_MAX_BYTES = 20 * 1024 * 1024

/** Default number of archived generations (`daemon.log.1` … `.3`). */
export const DEFAULT_LOG_KEEP = 3

/** How often the running daemon checks the redirected log's size. */
export const DEFAULT_LOG_ROTATION_INTERVAL_MS = 10 * 60 * 1000

const fstatAsync = promisify(fstat) as (fd: number) => Promise<Stats>

export interface RotateRedirectedLogOptions {
  /** Absolute path of the redirected daemon log. */
  path: string
  /** Rotate once the log is strictly larger than this many bytes. */
  maxBytes?: number
  /** How many archived generations to keep (`path.1` … `path.keep`). */
  keep?: number
  /**
   * Descriptor of the process's stdout. Injectable so tests can point it at
   * a temp file opened in append mode rather than the test runner's stdout.
   */
  stdoutFd?: number
  /** Injectable stat(2) for tests and custom environments. */
  stat?: (path: string) => Promise<Pick<Stats, "dev" | "ino" | "size">>
  /** Injectable fstat(2) for tests and custom environments. */
  fstat?: (fd: number) => Promise<Pick<Stats, "dev" | "ino" | "size" | "isFile">>
  /** Where to report a one-time failure (defaults to stderr). */
  log?: (line: string) => void
}

/** Whether a truncate failure has already disabled rotation in this process. */
let truncateDisabled = false
let truncateWarningLogged = false

/** Rename `from` over `to`, ignoring a missing source; tolerate Windows'
 *  refusal to overwrite an existing destination. */
async function moveIfExists(from: string, to: string): Promise<void> {
  try {
    await fsp.rename(from, to)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === "ENOENT") return
    if (code === "EEXIST" || code === "EPERM") {
      await fsp.rm(to, { force: true })
      try {
        await fsp.rename(from, to)
      } catch (retryErr) {
        if ((retryErr as NodeJS.ErrnoException).code === "ENOENT") return
        throw retryErr
      }
      return
    }
    throw err
  }
}

/**
 * Rotate the redirected daemon log once, if it is the file our stdout points
 * at and it is over `maxBytes`. Returns true when a rotation happened.
 * Best-effort: never throws.
 */
export async function rotateRedirectedLog(
  options: RotateRedirectedLogOptions,
): Promise<boolean> {
  if (truncateDisabled) return false
  const {
    path,
    maxBytes = DEFAULT_LOG_MAX_BYTES,
    keep = DEFAULT_LOG_KEEP,
    stdoutFd = 1,
  } = options
  const statImpl = options.stat ?? ((p: string) => fsp.stat(p))
  const fstatImpl = options.fstat ?? fstatAsync

  let stdoutStat: Pick<Stats, "dev" | "ino" | "size" | "isFile">
  try {
    stdoutStat = await fstatImpl(stdoutFd)
  } catch {
    return false
  }
  if (!stdoutStat.isFile()) return false

  let logStat: Pick<Stats, "dev" | "ino" | "size">
  try {
    logStat = await statImpl(path)
  } catch {
    return false
  }
  if (stdoutStat.dev !== logStat.dev || stdoutStat.ino !== logStat.ino) return false
  if (logStat.size <= maxBytes) return false

  try {
    const generations = Math.max(1, Math.floor(keep) || 1)
    for (let i = generations - 1; i >= 1; i--) {
      await moveIfExists(`${path}.${i}`, `${path}.${i + 1}`)
    }
    await fsp.copyFile(path, `${path}.1`)
  } catch {
    return false
  }

  try {
    // In place: keeps the service manager's descriptor on this inode.
    await fsp.truncate(path, 0)
  } catch (err) {
    // Windows can refuse to truncate a file another process holds open.
    // Stop trying for this process and report once instead of spamming the
    // timer; the next daemon restart retries.
    truncateDisabled = true
    if (!truncateWarningLogged) {
      truncateWarningLogged = true
      const message = `agentproto serve: could not truncate ${path} after archiving it to ${path}.1: ${
        err instanceof Error ? err.message : String(err)
      }`
      if (options.log) options.log(message)
      else {
        try {
          process.stderr.write(`${message}\n`)
        } catch {
          /* stderr unavailable — best effort */
        }
      }
    }
    return false
  }
  return true
}

export interface InstallLogRotationOptions extends RotateRedirectedLogOptions {
  /** Override the 10-minute timer interval (tests). */
  intervalMs?: number
}

/**
 * Run one rotation at boot (await it before the server starts listening),
 * then check on an unref'ed timer every 10 minutes. The check is an async
 * `stat`; the copy only happens when the log is over the limit.
 */
export async function installDaemonLogRotation(
  options: InstallLogRotationOptions,
): Promise<NodeJS.Timeout> {
  const { intervalMs = DEFAULT_LOG_ROTATION_INTERVAL_MS, ...rotateOptions } = options
  await rotateRedirectedLog(rotateOptions)
  const timer = setInterval(() => {
    void rotateRedirectedLog(rotateOptions).catch(() => undefined)
  }, intervalMs)
  timer.unref()
  return timer
}
