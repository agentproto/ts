import { constants } from "node:fs"
import { lstat, open } from "node:fs/promises"
import { join } from "node:path"
import { agentprotoHome } from "../agentproto-home.js"
import type { ImportedMcpEntry } from "./imports.js"

export const LOCAL_CREDENTIAL_PREFIX = "host-file:"
const limit = 8192

/** Operator-provisioned headers stay outside MCP snapshots and tool inventories. */
export async function resolveLocalCredentialFile(
  ref: string,
  key: string,
  entry: ImportedMcpEntry
): Promise<string | undefined> {
  const name = ref.slice(LOCAL_CREDENTIAL_PREFIX.length)
  if (!entry.snapshot.url || entry.resolve === "live" || entry.subsession !== "aip-59" ||
    entry.snapshot.type !== "http" || key.toLowerCase() !== "authorization" ||
    name !== entry.alias || !/^[a-z0-9][a-z0-9_-]{0,80}$/.test(name)) return undefined

  let target: URL
  try {
    target = new URL(entry.snapshot.url)
  } catch {
    return undefined
  }
  if (!["http:", "https:"].includes(target.protocol) ||
    !["127.0.0.1", "[::1]"].includes(target.hostname) || target.username || target.password) {
    return undefined
  }
  const uid = process.geteuid?.()
  if (uid === undefined) return undefined

  const directory = join(agentprotoHome(), "mcp-credentials")
  const dir = await lstat(directory)
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) !== 0) return undefined

  const handle = await open(join(directory, name + ".json"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const file = await handle.stat()
    const currentDir = await lstat(directory)
    if (!currentDir.isDirectory() || currentDir.ino !== dir.ino || currentDir.dev !== dir.dev ||
      !file.isFile() || file.uid !== uid || (file.mode & 0o077) !== 0 || file.size > limit) return undefined
    const buffer = Buffer.alloc(limit + 1)
    try {
      const { bytesRead } = await handle.read(buffer)
      if (bytesRead !== file.size || bytesRead > limit) return undefined
      const { url, value } = JSON.parse(buffer.toString("utf8", 0, bytesRead)) as { url?: unknown; value?: unknown }
      return url === target.href && typeof value === "string" && value.startsWith("Bearer ") &&
        !/[\x00-\x1f\x7f]/.test(value) ? value : undefined
    } finally {
      buffer.fill(0)
    }
  } finally {
    await handle.close()
  }
}
