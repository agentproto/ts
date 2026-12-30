/**
 * Thin FS layer for `~/.agentproto/config.json` — the daemon's own defaults
 * file (runtime/src/config.ts). The extension runs in Node with FS access, so
 * for WRITES it edits this file directly rather than going through a daemon
 * route (there is no config-write route today): the change lands the same way
 * `agentproto config set` lands it, and the boot-time knobs it touches need a
 * daemon restart to apply either way, so writing the file the daemon reads at
 * boot is the simplest correct path.
 *
 * Pure JSON parse/serialize decisions live in daemonConfig.logic.ts; this
 * module is only the disk I/O (read, atomic write) so the logic stays testable
 * without touching the real home directory.
 */

import { promises as fs, readFileSync, renameSync } from "node:fs"
import { INVALID_LINK_POLICY_WRITE, linkPolicyOfFile, linkPolicyOfText } from "@agentproto/runtime/link-policy-config"
import { withConfigLock } from "./config-lock.js"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

import { serializeConfig, setConfigKey } from "./daemonConfig.logic.js"
import { hasDuplicateKey } from "./json-keys.js"

/** `~/.agentproto/config.json` — same path runtime/src/config.ts uses. */
export function configFilePath(home: string = homedir()): string {
  return join(home, ".agentproto", "config.json")
}

/**
 * Read + parse config.json. Returns an empty object (NOT null) when the file
 * is missing, malformed, or unreadable — mirrors runtime `loadConfig`, so
 * callers can narrow `daemon.*` without null-guards. A malformed file is
 * treated as empty rather than throwing so the surface still opens.
 */
export async function readConfigFile(
  path: string = configFilePath(),
): Promise<Record<string, unknown>> {
  try {
    const raw = await fs.readFile(path, "utf8")
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return {}
  } catch {
    return {}
  }
}

/**
 * Read config.json for a read-modify-write, STRICTLY: no file is `{}`, but a file that exists and cannot be read, is not JSON or is not a JSON
 * object throws (the message names the fault, never the content). `readConfigFile` stays tolerant for display; a write must not start from its `{}`.
 */
function parseConfigForWrite(raw: string | null, path: string): Record<string, unknown> {
  if (raw === null) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    if (linkPolicyOfFile({ raw }).state === "invalid") throw new Error(INVALID_LINK_POLICY_WRITE)
    throw new Error(`${path} exists but is not valid JSON; nothing was written. Fix or move the file, then try again.`)
  }
  if (linkPolicyOfFile({ config: parsed, raw }).state === "invalid") throw new Error(INVALID_LINK_POLICY_WRITE)
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${path} exists but is not a JSON object; nothing was written. Fix or move the file, then try again.`)
  }
  // Same rule as the runtime's strict reader: saving would keep only the last of two equal keys.
  if ("access" in parsed && hasDuplicateKey(raw, parsed)) {
    throw new Error(`${path} exists but names a key twice while it has an access section; nothing was written. Fix or move the file, then try again.`)
  }
  return parsed as Record<string, unknown>
}

export async function readConfigFileStrict(path: string = configFilePath()): Promise<Record<string, unknown>> {
  return parseConfigForWrite(await currentRaw(path), path)
}

/**
 * Atomically write config.json: a unique temporary file in the same directory, synced, then renamed over the target. The file is 0600 (it can
 * hold credentials): one that was stricter keeps its mode, a wider or new one is 0600, never the umask's 0644. The caller passes the FULL desired
 * object (read → mutate via setConfigKey → write) — this does not deep-merge, matching runtime's "trust the caller's snapshot" contract.
 */
export async function writeConfigFile(
  next: Record<string, unknown>,
  path: string = configFilePath(),
  opts: { expectRaw?: string | null } = {},
): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true })
  let mode = 0o600
  try {
    const existing = (await fs.stat(path)).mode & 0o777
    if ((existing & ~0o600) === 0 && existing !== 0) mode = existing
  } catch {
    // New file: 0600.
  }
  const tmp = `${path}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`
  const handle = await fs.open(tmp, "wx", mode)
  try {
    try {
      if (process.platform !== "win32") await handle.chmod(mode)
      await handle.writeFile(serializeConfig(next), "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
    // The commit guard: the file still holds the text this write was computed from (`null`: no file). An editor, or a writer that does not take the
    // configuration lock, may have changed it since; then nothing is written.
    let raw: string | null
    try {
      raw = readFileSync(path, "utf8")
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
      raw = null
    }
    if (raw !== null && linkPolicyOfText(raw).state === "invalid") throw new Error(INVALID_LINK_POLICY_WRITE)
    if (opts.expectRaw !== undefined && raw !== opts.expectRaw) {
      throw new Error("config.json changed while it was being written; nothing was written, try again")
    }
    renameSync(tmp, path)
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined)
    throw err
  }
}

async function currentRaw(path: string): Promise<string | null> {
  try {
    return await fs.readFile(path, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
    throw new Error(`${path} exists but cannot be read; nothing was written. Fix or move the file, then try again.`)
  }
}

/**
 * Sets one dotted key: under the configuration lock shared with the CLI and the daemon (`config-lock.ts`, a copy of the runtime's, kept identical by a
 * test), a strict read, the change, an atomic 0600 write that only lands over the text that was read. Nothing is written when the file cannot be read,
 * the lock is not had in time (`ConfigLockError`), or the file changed meanwhile.
 */
export async function writeConfigKey(dotted: string, value: unknown, path: string = configFilePath()): Promise<void> {
  await withConfigLock(path, async () => {
    const raw = await currentRaw(path)
    await writeConfigFile(setConfigKey(parseConfigForWrite(raw, path), dotted, value), path, { expectRaw: raw })
  })
}
