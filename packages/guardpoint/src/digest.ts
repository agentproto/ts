import { createHash } from "node:crypto"

function stripDigestLines(bytes: Uint8Array): Uint8Array {
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const lines: Buffer[] = []
  let start = 0
  for (let i = 0; i <= input.length; i++) {
    if (i === input.length || input[i] === 0x0a) {
      const line = input.subarray(start, i)
      const trimmed = line.toString("utf8").trim()
      if (!trimmed.startsWith("digest:")) {
        lines.push(Buffer.from(line))
        if (i < input.length) lines.push(Buffer.from([0x0a]))
      }
      start = i + 1
    }
  }
  return Buffer.concat(lines)
}

function pathKey(path: string): Buffer {
  return Buffer.from(path, "utf8")
}

/**
 * guardpoint.rules-digest/v1 over the pack files. The manifest's `digest:`
 * lines are excluded before hashing; every other file contributes its
 * relative POSIX path, a NUL byte, and the lowercase hex SHA-256 of its bytes.
 */
export function rulesDigest(files: ReadonlyArray<{ path: string; bytes: Uint8Array }>): string {
  const sorted = [...files].sort((a, b) => Buffer.compare(pathKey(a.path), pathKey(b.path)))
  const parts: Buffer[] = []
  for (let i = 0; i < sorted.length; i++) {
    const file = sorted[i]
    if (!file) continue
    if (i > 0) parts.push(Buffer.from([0x0a]))
    const bytes = file.path === "manifest.yaml" ? stripDigestLines(file.bytes) : file.bytes
    const hash = createHash("sha256").update(bytes).digest("hex")
    parts.push(pathKey(file.path), Buffer.from([0x00]), Buffer.from(hash, "utf8"))
  }
  return createHash("sha256").update(Buffer.concat(parts)).digest("hex")
}
