/**
 * Path redaction for catalogue text fields: when the caller did not ask for
 * `full: true`, absolute local paths in error messages/reasons are masked.
 * Known roots replace whole paths (including paths with spaces); a generic
 * token pattern catches any other Unix/Windows absolute path.
 */

const ABS_PATH = /(^|[\s"'(`=:\[,])((?:\/(?:[^\s"'`),;:\]}]+)|\b[A-Za-z]:\\[^\s"'`),;:\]}]+))/g

export function redactPaths(text: string, full: boolean, known: readonly (string | undefined)[] = []): string {
  if (full) return text
  let out = text
  for (const path of [...known].filter((p): p is string => typeof p === "string" && p.length > 1).sort((a, b) => b.length - a.length)) {
    out = out.split(path).join("<path>")
  }
  return out.replace(ABS_PATH, "$1<path>")
}
