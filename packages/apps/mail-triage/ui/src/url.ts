/** Only http(s) addresses may reach an href or the host's link opener. */
export function safeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return /^https?:\/\//i.test(trimmed) ? trimmed : undefined
}

/** A link target set on the installation: an http(s) address or a path on the host. */
export function safeHostUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return safeHttpUrl(trimmed) ?? (/^\/(?![/\\])/.test(trimmed) ? trimmed : undefined)
}
