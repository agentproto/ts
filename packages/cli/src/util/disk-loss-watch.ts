/**
 * Stops the daemon when the disk it runs from goes away.
 *
 * When an external volume drops and comes back, every file the process had open
 * on it is dead for good (`EIO`), even though the same paths work again. The
 * daemon then keeps its port and burns CPU without ever answering, and a
 * supervisor that only looks at "is the process alive" leaves it there.
 *
 * The check runs on a worker thread because the main one may be the first thing
 * to hang. It reads one byte through descriptors opened at boot: only a dead
 * file fails that read, so a busy machine or a blocked event loop cannot trip
 * it, and neither can an upgrade that replaces the file on disk. A network mount
 * whose server hangs without an error is out of scope: the read just waits.
 */

import { existsSync, lstatSync, readFileSync, statSync } from "node:fs"
import { dirname } from "node:path"
import { Worker } from "node:worker_threads"

/** `EX_TEMPFAIL`. Non-zero, so launchd and systemd start the daemon again. */
export const DISK_LOST_EXIT_CODE = 75

const CHECK_INTERVAL_MS = 2_000
/** How long the orderly shutdown gets before the process is killed. */
const SHUTDOWN_GRACE_MS = 5_000

/** Kept as source text: a lost disk cannot serve a module file any more. */
const WORKER_SOURCE = `
const fs = require("node:fs")
const { parentPort, workerData } = require("node:worker_threads")
const DEAD = new Set(["EIO", "ENXIO", "ENODEV", "ESTALE", "EBADF"])
const say = line => { try { fs.writeSync(2, new Date().toISOString() + " [disk-watch] " + line + "\\n") } catch {} }
const byte = Buffer.alloc(1)
const held = []
let missing = workerData.files
// A file the daemon has not written yet joins the watch once it is there.
const hold = () => {
  missing = missing.filter(path => {
    try { held.push({ path, fd: fs.openSync(path, "r"), misses: 0 }) } catch { return true }
    return false
  })
}
hold()
let lostAt = 0
setInterval(() => {
  // Signal 0 does nothing; it keeps the kill path loaded while the disk is there.
  process.kill(process.pid, 0)
  if (lostAt) {
    if (Date.now() - lostAt < workerData.graceMs) return
    say("shutdown did not finish, killing the process")
    process.kill(process.pid, "SIGKILL")
    return
  }
  hold()
  for (const file of held) {
    try {
      fs.readSync(file.fd, byte, 0, 1, 0)
      file.misses = 0
    } catch (error) {
      if (!DEAD.has(error.code) || ++file.misses < 2) continue
      lostAt = Date.now()
      say("disk lost: " + error.code + " reading " + file.path + ". Stopping so the supervisor starts a fresh daemon.")
      parentPort.postMessage("lost")
      return
    }
  }
}, workerData.intervalMs)
`

export interface DiskLossWatchOptions {
  /** Regular files the daemon depends on, e.g. its entry and the node binary.
   *  One that does not exist yet is picked up when it appears. */
  files: readonly string[]
  /** Orderly shutdown. The process is killed if it outlives the grace period. */
  onLost: () => void
  intervalMs?: number
  graceMs?: number
}

export function startDiskLossWatch(opts: DiskLossWatchOptions): void {
  const gaveUp = (error: unknown): void => {
    process.stderr.write(`[disk-watch] not watching: ${error instanceof Error ? error.message : String(error)}\n`)
  }
  try {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        files: [...new Set(opts.files)],
        intervalMs: opts.intervalMs ?? CHECK_INTERVAL_MS,
        graceMs: opts.graceMs ?? SHUTDOWN_GRACE_MS,
      },
      resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 4 },
    })
    worker.on("message", opts.onLost)
    worker.on("error", gaveUp)
    worker.unref()
  } catch (error) {
    // The watch is a safety net: a daemon without it is better than no daemon.
    gaveUp(error)
  }
}

/** What the volume check asks of the system. */
export interface VolumeProbe {
  exists: (path: string) => boolean
  /** Is a volume mounted at this mount point? */
  mounted: (mount: string) => boolean
  /** Is a volume supposed to be there, so that a plain directory is a leftover? */
  expected: (mount: string) => boolean
}

/** The mount points listed in an fstab, or in /proc/self/mounts (same format). */
export function fstabMounts(text: string): string[] {
  return text
    .split("\n")
    .map(line => line.trim())
    .filter(line => line !== "" && !line.startsWith("#"))
    .map(line => (line.split(/\s+/)[1] ?? "").replace(/\\040/g, " "))
    .filter(mount => mount.startsWith("/"))
}

function mountsIn(file: string): string[] {
  try {
    return fstabMounts(readFileSync(file, "utf8"))
  } catch {
    return []
  }
}

export const systemVolumes: VolumeProbe = {
  exists: existsSync,
  mounted: mount => {
    // Linux says it outright, including a bind mount, which shares its
    // parent's device and would otherwise be waited for without end.
    if (mountsIn("/proc/self/mounts").includes(mount)) return true
    try {
      // The mount point may well exist while nothing is mounted there, so its
      // presence proves nothing. A mounted volume is another device than its
      // parent directory. macOS lists the boot volume as a symlink to "/".
      const { dev } = statSync(mount)
      return lstatSync(mount).isSymbolicLink() || dev !== statSync(dirname(mount)).dev
    } catch {
      return false
    }
  },
  expected: mount => {
    // macOS keeps /Volumes for volumes. Elsewhere a plain directory under /mnt
    // is a fair workspace, unless fstab says a volume belongs there.
    if (mount.startsWith("/Volumes/")) return true
    return mountsIn("/etc/fstab").includes(mount)
  },
}

/**
 * The mount point `path` is waiting for, when nothing is mounted there. A path
 * that exists all the same is a leftover on the parent disk if a volume is
 * expected at the mount point (starting there would write to the wrong disk),
 * and a normal directory otherwise.
 */
export function missingVolume(path: string, probe: VolumeProbe = systemVolumes): string | undefined {
  const mount = /^(?:\/Volumes\/[^/]+|\/mnt\/[^/]+|(?:\/run)?\/media\/[^/]+\/[^/]+)(?=\/|$)/.exec(path)?.[0]
  if (mount === undefined || probe.mounted(mount)) return undefined
  return probe.expected(mount) || !probe.exists(path) ? mount : undefined
}

const FIRST_WAIT_MS = 2_000
const LONGEST_WAIT_MS = 60_000

/**
 * Holds the boot while the volume behind `path` is not mounted, checking less
 * and less often. Exiting instead would have the supervisor relaunch in a loop
 * for as long as the disk is away.
 */
export async function waitForVolume(
  path: string,
  deps: {
    probe?: VolumeProbe
    sleep?: (ms: number) => Promise<void>
    log?: (line: string) => void
  } = {},
): Promise<void> {
  const sleep = deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const log = deps.log ?? (line => void process.stderr.write(`${line}\n`))
  let wait = FIRST_WAIT_MS
  let volume = missingVolume(path, deps.probe)
  if (volume === undefined) return
  while (volume !== undefined) {
    log(`[disk-watch] volume ${volume} is not mounted, next check in ${wait / 1000}s`)
    await sleep(wait)
    wait = Math.min(wait * 2, LONGEST_WAIT_MS)
    volume = missingVolume(path, deps.probe)
  }
  log(`[disk-watch] volume is back, starting`)
}
