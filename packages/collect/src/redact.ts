import type { SecretsPort } from "./transport"

const MARK = "[redacted]"
/** Shorter values are not redacted: replacing a one- or two-character string would mangle every message. */
const MIN_LENGTH = 4

/** A `SecretsPort` that remembers every value it hands out, and can scrub them from text and JSON. */
export interface SecretRecorder extends SecretsPort {
  /** Text with every value seen so far (raw, percent-encoded, form-encoded, JSON-escaped) replaced by `[redacted]`. */
  redact(text: string): string
  /** The same applied to every string inside a JSON-like value (keys included). Returns a copy. */
  redactJson<T>(value: T): T
}

export function isSecretRecorder(port: SecretsPort | undefined): port is SecretRecorder {
  return !!port && typeof (port as SecretRecorder).redact === "function" && typeof (port as SecretRecorder).redactJson === "function"
}

/**
 * Wrap a secrets port so every value it resolves during a run is added to a
 * redaction set. Pass the recorder to the collector and to anything else that
 * resolves secrets (an API transport), so they share one set.
 */
export function recordSecrets(port: SecretsPort): SecretRecorder {
  if (isSecretRecorder(port)) return port
  const forms = new Set<string>()
  let ordered: string[] = []
  const add = (value: string) => {
    if (value.length < MIN_LENGTH) return
    for (const f of [value, encodeURIComponent(value), encodeURIComponent(value).replace(/%20/g, "+"), JSON.stringify(value).slice(1, -1)]) {
      if (f.length >= MIN_LENGTH) forms.add(f)
    }
    ordered = [...forms].sort((a, b) => b.length - a.length)
  }
  const redact = (text: string): string => {
    let out = text
    for (const f of ordered) if (out.includes(f)) out = out.split(f).join(MARK)
    return out
  }
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return redact(v)
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === "object") {
      const o: Record<string, unknown> = {}
      for (const [k, x] of Object.entries(v)) o[redact(k)] = walk(x)
      return o
    }
    return v
  }
  return {
    async get(name) {
      const value = await port.get(name)
      if (value) add(value)
      return value
    },
    redact,
    redactJson: <T>(v: T) => (ordered.length === 0 ? v : (walk(v) as T)),
  }
}
