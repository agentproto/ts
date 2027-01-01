/** The `content-type` of a video relayed from another service: a `video/<subtype>`, rebuilt without its parameters, else plain bytes. */
export function relayedVideoType(upstream: string): string {
  const match = /^\s*(video\/[\w.+-]+)\s*(;[^,]*)?$/i.exec(upstream)
  return match ? match[1]!.toLowerCase() : "application/octet-stream"
}
