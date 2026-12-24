/** Two small text helpers of the sessions registry (moved out of `sessions.ts`, unchanged). */

/** The caller's own ask for the index sidecar: the outgoing message's text
 *  blocks, with a daemon-composed system preamble stripped off the front —
 *  mirrors `transcript-writer.ts`'s `recordPrompt` extraction so `sessions
 *  find`/`recap` show the human's words, not the boilerplate. */
export function promptTextForIndex(message: unknown, system: string | undefined): string {
  const text =
    typeof message === "string"
      ? message
      : (Array.isArray(message) ? message : [message])
          .map(b =>
            b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string"
              ? (b as { text: string }).text
              : "",
          )
          .filter(Boolean)
          .join("\n")
  if (system && text.startsWith(system)) return text.slice(system.length).replace(/^\n\n/, "")
  return text
}

/** Minimal shell-quote — wraps args containing whitespace or quotes
 *  so the rendered `command` field is copy-pasteable. */
export function quoteArg(arg: string): string {
  if (arg === "") return '""'
  if (/^[a-zA-Z0-9._/=:@,+-]+$/.test(arg)) return arg
  return `"${arg.replace(/(["\\$`])/g, "\\$1")}"`
}
