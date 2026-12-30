/**
 * Reads the registry afresh at every call: no cache, never a write, never a
 * throw. It answers ok, missing or invalid. Whether the registry is in service,
 * so what a missing one means for a door, is the door's knowledge, not this
 * reader's.
 *
 * The file and its `access` directory must be real ones (no symlink), owned by
 * the current user and not writable by group or others. On Windows the owner and
 * permission-bit checks are skipped (there are no POSIX owners or modes there).
 */

import { constants } from "node:fs"
import { lstat, open } from "node:fs/promises"
import { dirname } from "node:path"
import { agentprotoPath } from "../agentproto-home.js"
import { registryWarnings } from "./evaluated.js"
import { parseRegistry, type AccessRegistry } from "./format.js"
import { hasDuplicateKey } from "./json-keys.js"

export const MAX_REGISTRY_BYTES = 4 * 1024 * 1024

export type RegistryRead =
  /** `warnings`: the bindings this version does not fully evaluate. They never change a decision. */
  | { state: "ok"; registry: AccessRegistry; warnings: readonly string[] }
  /** There is no registry file, with or without the `access` directory. */
  | { state: "missing"; message: string }
  /** Unreadable or not valid. `reason` names positions and rules only, never a value from the file. */
  | { state: "invalid"; reason: string; message: string }

/** Fixed sentences an owner can be shown away from the machine: no path, no value. */
export const MISSING_MESSAGE = "The access records are missing. All access is refused until they are restored on the machine that runs the host."
export const INVALID_MESSAGE = "The access records cannot be used. All access is refused until they are repaired on the machine that runs the host."

export function accessRegistryPath(): string {
  return agentprotoPath("access", "registry.json")
}

/** The writer's copy of the last revision it wrote. Read by repair only, never to decide. */
export function accessRegistryCopyPath(): string {
  return agentprotoPath("access", "registry.copy.json")
}

const invalid = (reason: string): RegistryRead => ({ state: "invalid", reason, message: INVALID_MESSAGE })

/** Why these owner and mode bits cannot be trusted, if they cannot. */
export function untrusted(stat: { uid: number; mode: number }, what: string): string | undefined {
  if (process.platform === "win32") return undefined
  if (stat.uid !== process.getuid?.()) return `${what} is not owned by the current user`
  if ((stat.mode & 0o022) !== 0) return `${what} is writable by group or others`
  return undefined
}

/** The reading of a parsed JSON value; `now` only words the warnings. Never throws. */
export function registryRead(raw: unknown, now: Date = new Date()): RegistryRead {
  const parsed = parseRegistry(raw)
  if (!("registry" in parsed)) return invalid(parsed.reason)
  return { state: "ok", registry: parsed.registry, warnings: registryWarnings(parsed.registry, now) }
}

export async function readAccessRegistry(): Promise<RegistryRead> {
  try {
    const path = accessRegistryPath()
    const directory = await lstat(dirname(path))
    if (!directory.isDirectory()) return invalid("the access directory is not a directory")
    const distrust = untrusted(directory, "the access directory")
    if (distrust) return invalid(distrust)
    return await readRegistryFile(path)
  } catch (err) {
    return failed(err)
  }
}

const failed = (err: unknown): RegistryRead =>
  (err as NodeJS.ErrnoException).code === "ENOENT"
    ? { state: "missing", message: MISSING_MESSAGE }
    : invalid("the registry cannot be read")

/** One registry file, read as strictly as the registry itself; its directory is not looked at. Never throws. */
export async function readRegistryFile(path: string): Promise<RegistryRead> {
  try {
    const link = await lstat(path)
    if (!link.isFile()) return invalid("the registry is not a regular file")
    // NOFOLLOW and NONBLOCK: a symlink or a pipe swapped in after `lstat` neither redirects nor hangs the read.
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await file.stat()
      if (!stat.isFile()) return invalid("the registry is not a regular file")
      const distrustFile = untrusted(stat, "the registry")
      if (distrustFile) return invalid(distrustFile)
      const buffer = Buffer.alloc(MAX_REGISTRY_BYTES + 1)
      let length = 0
      for (;;) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)
        length += bytesRead
        if (bytesRead === 0 || length === buffer.length) break
      }
      if (length > MAX_REGISTRY_BYTES) return invalid("the registry is too large")
      const text = buffer.toString("utf8", 0, length)
      let raw: unknown
      try {
        raw = JSON.parse(text)
      } catch {
        return invalid("the registry is not JSON")
      }
      if (hasDuplicateKey(text, raw)) return invalid("the registry names a key twice")
      return registryRead(raw)
    } finally {
      await file.close()
    }
  } catch (err) {
    return failed(err)
  }
}

/**
 * What a file says, trusted or not: for repair, to compare and to start above the
 * revision a broken file names. Never read to decide anything.
 */
export async function peekRegistryFile(path: string): Promise<{ text: string; revision: number } | undefined> {
  try {
    if (!(await lstat(path)).isFile()) return undefined
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > MAX_REGISTRY_BYTES) return undefined
      const text = await file.readFile("utf8")
      let revision = 0
      try {
        const named = (JSON.parse(text) as { revision?: unknown } | null)?.revision
        // An absurd number would leave no revision to go on with.
        if (Number.isSafeInteger(named) && (named as number) > 0 && (named as number) < 1e12) revision = named as number
      } catch {
        // Not JSON: it names no revision.
      }
      return { text, revision }
    } finally {
      await file.close()
    }
  } catch {
    return undefined
  }
}
