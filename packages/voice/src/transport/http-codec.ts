/**
 * Shared framing of the HTTP transport (see http-server.ts for the protocol).
 * Browser safe: no Node API.
 */

/** One wire frame: a JSON control/text frame (`t`) or a binary PCM frame (`b`, base64). */
export type HttpFrame = { k: "t"; d: string } | { k: "b"; d: string }

export function toBase64(bytes: Uint8Array): string {
  let bin = ""
  const step = 0x8000
  for (let i = 0; i < bytes.byteLength; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step))
  }
  return btoa(bin)
}

export function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function frameOf(data: string | ArrayBufferView | ArrayBuffer): HttpFrame {
  if (typeof data === "string") return { k: "t", d: data }
  const bytes =
    data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return { k: "b", d: toBase64(bytes) }
}

export function isFrame(v: unknown): v is HttpFrame {
  if (!v || typeof v !== "object") return false
  const f = v as { k?: unknown; d?: unknown }
  return (f.k === "t" || f.k === "b") && typeof f.d === "string"
}

/** Value of the `Content-Type` of the downstream. */
export const HTTP_STREAM_CONTENT_TYPE = "text/event-stream"
