/**
 * What of a provider's boot line a session may show. The daemon log keeps the
 * raw line; a session notice is stored and read back by callers.
 */
import { redactErrorText } from "../../lifecycle/error-detail.js"
import { isSecretEnvName, makeRedactor } from "../../sandbox/exec-env-profiles.js"

const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi
/** A link's query or fragment can carry a one-time code. */
const URL_TAIL = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#]+[?#])\S+/gi

/** Shapes the shared redaction does not cover, mostly in what a box prints. */
const EXTRA_SHAPES: readonly [RegExp, string][] = [
  [/\b(?:glpat-|gaara_|e2b_)[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  [/("[^"]*(?:api[_-]?key|token|secret|passw(?:or)?d|credential|authorization)[^"]*"\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"[redacted]"'],
  [/(--[a-z-]*(?:token|secret|password|key)[a-z-]*(?:=|\s+))(?:"[^"]*"|'[^']*'|\S+)/gi, "$1[redacted]"],
  // A bare hex run this long is more often a token than anything to read. Box
  // ids are dashed UUIDs and stay.
  [/\b[0-9a-f]{32,}\b/gi, "[redacted]"],
]

/** Every masking a session-facing boot text goes through. */
function masked(text: string): string {
  const urls = text.replace(URL_CREDENTIALS, "$1[redacted]@").replace(URL_TAIL, "$1[redacted]")
  return redactErrorText(EXTRA_SHAPES.reduce((out, [shape, to]) => out.replace(shape, to), urls))
}

/** Every string under a secret-like name, however deep: provider config and
 *  host env. */
export function secretValuesOf(...records: (Record<string, unknown> | undefined)[]): string[] {
  const found: string[] = []
  const walk = (value: unknown, secret: boolean, depth: number): void => {
    if (typeof value === "string") {
      if (secret) found.push(value)
    } else if (value !== null && typeof value === "object" && depth < 5) {
      for (const [name, child] of Object.entries(value)) walk(child, secret || isSecretEnvName(name), depth + 1)
    }
  }
  for (const record of records) walk(record, false, 0)
  return found
}

/** The masked line, or `undefined` when it must not reach the session: a
 *  box's boot diagnostics (its logs and processes) and any multi-line dump. */
export function bootNotice(line: string, secretValues: readonly string[]): string | undefined {
  if (line.includes("\n") || /boot diagnostics/i.test(line)) return undefined
  const forms = secretValues.flatMap(value => [value, encodeURIComponent(value)])
  return masked(makeRedactor(forms)(line))
}

/** A failed boot's message as the session keeps it: a provider may append the
 *  box's diagnostics, which stay in the daemon log and the spawn answer. */
export function bootFailureText(message: string): string {
  const text = message.split(/\n+--- boot diagnostics ---/i)[0] ?? message
  return masked(text)
}
