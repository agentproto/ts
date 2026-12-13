/**
 * Machine-wide slot lock: N slots shared by every process on the host.
 *
 * One implementation, two consumers:
 *   - `scripts/gate.mjs` (the `pnpm gate` runner) imports this file directly;
 *   - the command guard shim (`command-guard-shim.ts`) embeds the SOURCE of
 *     {@link machineSlotKit} into the generated shim, which must stay a
 *     self-contained program (no import of the runtime at shim time).
 *
 * That second use is why `machineSlotKit` references nothing outside its own
 * body: the node modules it needs come in as arguments, and every helper is
 * declared inside it. Keep it that way (the shim tests run the embedded copy).
 *
 * Protocol: slot 0 is the directory `<base>`, slot i is `<base>.<i>`. Taking a
 * slot is `mkdir` (atomic on every platform; `flock(1)` does not exist on
 * macOS), then an `info.json` with the holder's pid and a random token. A slot
 * whose holder pid is dead is stale and is taken over (rename, then re-check,
 * so two waiters never both win), which makes a killed holder unable to leak a
 * slot. Release only removes a slot that still carries the caller's token.
 *
 * Typed by `machine-slots.d.mts`.
 */

/** Default foreground wait for a slot before giving up (gate and guard). */
export const DEFAULT_WAIT_TIMEOUT_MS = 8 * 60_000
/** Default poll interval while waiting for a slot. */
export const DEFAULT_POLL_MS = 5_000

/**
 * The slot primitives, bound to the given `node:fs` and `node:path` modules.
 * Synchronous on purpose: the guard shim is a synchronous program.
 */
export function machineSlotKit(fs, path, groupHasLiveMembers) {
  const LOCK_INFO = "info.json"
  // A slot dir is created before its info file is written; within this window
  // an unreadable info file means "being written", not "stale".
  const INFO_GRACE_MS = 10000

  function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (err) {
      // EPERM = exists but owned by someone else: alive.
      return Boolean(err && err.code === "EPERM")
    }
  }

  function groupAlive(group) {
    if (!Number.isInteger(group) || group <= 0) return false
    try {
      process.kill(-group, 0)
      return groupHasLiveMembers ? groupHasLiveMembers(group) : true
    } catch (err) {
      return Boolean(err && err.code === "EPERM")
    }
  }

  /** Slot 0 is `<base>`, slot i is `<base>.<i>`. */
  function slotPaths(base, slots) {
    const n = Math.max(1, Math.floor(Number(slots)) || 1)
    const out = []
    for (let i = 0; i < n; i++) out.push(i === 0 ? base : base + "." + i)
    return out
  }

  function readInfo(dir) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, LOCK_INFO), "utf8"))
      return parsed && typeof parsed === "object" ? parsed : null
    } catch {
      return null
    }
  }

  /** True when the slot at `dir` has no live holder. */
  function isStale(dir, info, now) {
    if (info) return info.processGroup ? !groupAlive(info.processGroup) : !pidAlive(info.pid)
    try {
      return now - fs.statSync(dir).mtimeMs > INFO_GRACE_MS
    } catch {
      return false
    }
  }

  /** Remove a stale slot without clobbering a live one that replaced it:
   *  rename is atomic, so only one waiter wins; we then re-check what we moved. */
  function reclaim(dir, seenPid) {
    const graveyard = dir + ".stale-" + process.pid + "-" + Date.now()
    try {
      fs.renameSync(dir, graveyard)
    } catch {
      return false
    }
    const moved = readInfo(graveyard)
    if (moved && moved.pid !== seenPid && pidAlive(moved.pid)) {
      try {
        fs.renameSync(graveyard, dir)
      } catch {
        /* lost the race again; the holder re-creates on its next poll */
      }
      return false
    }
    fs.rmSync(graveyard, { recursive: true, force: true })
    return true
  }

  const INSTALL_OWNER_PREFIX = "owner-"

  function readInstallOwner(dir) {
    try {
      const file = fs.readdirSync(dir).find(name => name.startsWith(INSTALL_OWNER_PREFIX))
      if (!file) return null
      const info = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"))
      return file === INSTALL_OWNER_PREFIX + info.token ? { file, info } : null
    } catch {
      return null
    }
  }

  function reclaimInstall(dir, owner) {
    // The generation is part of the filename. A delayed cleanup can only
    // unlink its own generation, and rmdir cannot remove a new, nonempty lease.
    try {
      if (owner) fs.unlinkSync(path.join(dir, owner.file))
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err
    }
    try {
      fs.rmdirSync(dir)
    } catch (err) {
      if (!err || !["ENOENT", "ENOTEMPTY", "EEXIST"].includes(err.code)) throw err
    }
  }

  function tryAcquireInstall(dir, token, now, extra) {
    const staged = fs.mkdtempSync(dir + ".pending-")
    const info = {
      ...extra,
      pid: process.pid,
      startedAt: new Date(now).toISOString(),
      cwd: process.cwd(),
      token,
    }
    try {
      fs.writeFileSync(path.join(staged, INSTALL_OWNER_PREFIX + token), JSON.stringify(info))
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          fs.renameSync(staged, dir)
          return { held: false, info }
        } catch (err) {
          if (!err || !["EEXIST", "ENOTEMPTY"].includes(err.code)) throw err
          const owner = readInstallOwner(dir)
          if (owner && !isStale(dir, owner.info, now)) return { held: true, info: owner.info }
          reclaimInstall(dir, owner)
        }
      }
      return { held: true, info: readInstallOwner(dir)?.info ?? null }
    } finally {
      fs.rmSync(staged, { recursive: true, force: true })
    }
  }

  /** Try to take the slot at `dir`. `extra` fields ride along in its info. */
  function tryAcquireSlot(dir, token, now, extra) {
    if (extra && extra.installQuota) return tryAcquireInstall(dir, token, now, extra)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.mkdirSync(dir)
      } catch (err) {
        if (!err || err.code !== "EEXIST") throw err
        const info = readInfo(dir)
        if (!isStale(dir, info, now)) return { held: true, info: info }
        if (!reclaim(dir, info ? info.pid : undefined)) return { held: true, info: readInfo(dir) }
        continue
      }
      const info = Object.assign({}, extra || {}, {
        pid: process.pid,
        startedAt: new Date(now).toISOString(),
        cwd: process.cwd(),
        token: token,
      })
      fs.writeFileSync(path.join(dir, LOCK_INFO), JSON.stringify(info) + "\n")
      return { held: false, info: info }
    }
    return { held: true, info: readInfo(dir) }
  }

  /**
   * Take the first free slot among `paths`. Returns `{ index, path, info }`
   * on success (`index >= 0`), else `{ index: -1, holders }` with the info of
   * every live holder seen.
   */
  function acquireFirstFree(paths, token, now, extra) {
    fs.mkdirSync(path.dirname(paths[0]), { recursive: true })
    const holders = []
    for (let i = 0; i < paths.length; i++) {
      const res = tryAcquireSlot(paths[i], token, now, extra)
      if (!res.held) return { index: i, path: paths[i], info: res.info, holders: holders }
      if (res.info) holders.push(Object.assign({ slot: i }, res.info))
    }
    return { index: -1, path: null, info: null, holders: holders }
  }

  /** Info of every slot among `paths` that has a live holder. Read-only. */
  function liveHolders(paths, now) {
    const out = []
    for (let i = 0; i < paths.length; i++) {
      let exists = true
      try {
        fs.statSync(paths[i])
      } catch {
        exists = false
      }
      if (!exists) continue
      const info = readInfo(paths[i])
      if (!isStale(paths[i], info, now)) out.push(Object.assign({ slot: i }, info || {}))
    }
    return out
  }

  /** Release the slot at `dir` only if it still carries `token`. */
  function releaseSlot(dir, token) {
    const info = readInfo(dir)
    if (!info || info.token !== token) return
    fs.rmSync(dir, { recursive: true, force: true })
  }

  /** `pid 123 (pnpm build) in /x since <iso>` for each holder. */
  function describeHolders(holders) {
    if (!holders || holders.length === 0) return "an unknown holder"
    return holders
      .map(function (h) {
        const what = h.command ? " (" + h.command + ")" : ""
        const who = h.session ? " session " + h.session : ""
        return "pid " + (h.pid == null ? "?" : h.pid) + what + who + " in " + (h.cwd || "?") + " since " + (h.startedAt || "?")
      })
      .join("; ")
  }

  return {
    LOCK_INFO: LOCK_INFO,
    pidAlive: pidAlive,
    slotPaths: slotPaths,
    readInfo: readInfo,
    tryAcquireSlot: tryAcquireSlot,
    acquireFirstFree: acquireFirstFree,
    liveHolders: liveHolders,
    releaseSlot: releaseSlot,
    describeHolders: describeHolders,
  }
}
