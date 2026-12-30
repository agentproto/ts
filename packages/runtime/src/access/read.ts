/**
 * Reads the registry afresh at every call: no cache, never a write, never a
 * throw. It answers ok, missing or invalid. Whether the registry is in service,
 * so what a missing one means for a door, is the door's knowledge, not this
 * reader's.
 *
 * On Windows the owner and permission-bit checks are skipped (there are no POSIX
 * owners or modes there); the file must still be a regular file.
 */

import { constants } from "node:fs"
import { lstat, open } from "node:fs/promises"
import { agentprotoPath } from "../agentproto-home.js"
import { registryWarnings } from "./evaluated.js"
import { parseRegistry, type AccessRegistry } from "./format.js"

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

const invalid = (reason: string): RegistryRead => ({ state: "invalid", reason, message: INVALID_MESSAGE })

/** The reading of a parsed JSON value. Never throws. */
export function registryRead(raw: unknown): RegistryRead {
  const parsed = parseRegistry(raw)
  if (!("registry" in parsed)) return invalid(parsed.reason)
  return { state: "ok", registry: parsed.registry, warnings: registryWarnings(parsed.registry) }
}

export async function readAccessRegistry(): Promise<RegistryRead> {
  try {
    const path = accessRegistryPath()
    const link = await lstat(path)
    if (!link.isFile()) return invalid("the registry is not a regular file")
    // NOFOLLOW and NONBLOCK: a symlink or a pipe swapped in after `lstat` neither redirects nor hangs the read.
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await file.stat()
      if (!stat.isFile()) return invalid("the registry is not a regular file")
      if (process.platform !== "win32") {
        if (stat.uid !== process.getuid?.()) return invalid("the registry is not owned by the current user")
        if ((stat.mode & 0o022) !== 0) return invalid("the registry is writable by group or others")
      }
      const buffer = Buffer.alloc(MAX_REGISTRY_BYTES + 1)
      let length = 0
      for (;;) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)
        length += bytesRead
        if (bytesRead === 0 || length === buffer.length) break
      }
      if (length > MAX_REGISTRY_BYTES) return invalid("the registry is too large")
      let raw: unknown
      try {
        raw = JSON.parse(buffer.toString("utf8", 0, length))
      } catch {
        return invalid("the registry is not JSON")
      }
      return registryRead(raw)
    } finally {
      await file.close()
    }
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "missing", message: MISSING_MESSAGE }
      : invalid("the registry cannot be read")
  }
}
