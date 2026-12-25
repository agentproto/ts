/** The body of `res` as text, or `undefined` past `maxBytes` (the rest is not read). */
export async function boundedText(res: Response, maxBytes: number): Promise<string | undefined> {
  if (res.body === null) return ""
  const chunks: Uint8Array[] = []
  let size = 0
  // Leaving the loop cancels the body.
  for await (const chunk of res.body) {
    size += chunk.byteLength
    if (size > maxBytes) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}
