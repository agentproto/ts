/**
 * What of a provider's boot line a session may show. The daemon log keeps the
 * raw line; a session notice is stored and read back by callers.
 */
import { redactErrorText } from "../../lifecycle/error-detail.js"
import { isSecretEnvName, makeRedactor } from "../../sandbox/exec-env-profiles.js"

const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi
/** A link's query or fragment can carry a one-time code. */
const URL_TAIL = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#]+[?#])\S+/gi

/** The values under secret-like names: provider config and host env. */
export function secretValuesOf(...records: (Record<string, unknown> | undefined)[]): string[] {
  return records.flatMap(record =>
    Object.entries(record ?? {}).flatMap(([name, value]) =>
      isSecretEnvName(name) && typeof value === "string" ? [value] : [],
    ),
  )
}

/** The masked line, or `undefined` when it must not reach the session: a
 *  box's boot diagnostics (its logs and processes) and any multi-line dump. */
export function bootNotice(line: string, secretValues: readonly string[]): string | undefined {
  if (line.includes("\n") || /boot diagnostics/i.test(line)) return undefined
  const known = makeRedactor(secretValues)(line)
  return redactErrorText(known.replace(URL_CREDENTIALS, "$1[redacted]@").replace(URL_TAIL, "$1[redacted]"))
}

/** A failed boot's message as the session keeps it: a provider may append the
 *  box's diagnostics, which stay in the daemon log and the spawn answer. */
export function bootFailureText(message: string): string {
  const text = message.split(/\n+--- boot diagnostics ---/i)[0] ?? message
  return redactErrorText(text.replace(URL_CREDENTIALS, "$1[redacted]@").replace(URL_TAIL, "$1[redacted]"))
}
