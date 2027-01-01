/**
 * Secret detection for MCP import URLs and arguments. Shared by the daemon's
 * `/mcps/login` route and `agentproto mcp add` so both accept and refuse the
 * same inputs: an import URL is stored in clear in `imported-mcps.json`.
 */

export const SECRET_NAME = /token|secret|passw(or)?d|api[-_]?key|access[-_]?key|private[-_]?key|credentials?|authorization|bearer/i
export const SECRET_SHAPE =
  /^(sk[-_][\w-]{8,}|gh[pousr]_\w{8,}|github_pat_\w{8,}|glpat-[\w-]{8,}|xox[abposr]-[\w-]{8,}|AKIA[0-9A-Z]{16}|AIza[\w-]{20,}|r8_\w{8,}|hf_\w{8,}|npm_\w{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)|^bearer\s+[^$\s]/i

export const isSecretPlaceholder = (v: string): boolean => v.includes("${")
export const isSecretParam = (k: string): boolean => SECRET_NAME.test(k) || /^(key|sig|signature|auth)$/i.test(k)

/** Embedded credentials or secret-looking query parameters in an import URL. */
export function urlHoldsSecret(url: URL): boolean {
  if (url.password || url.username) return true
  return [...url.searchParams].some(
    ([k, v]) => !isSecretPlaceholder(v) && v !== "" && (isSecretParam(k) || SECRET_SHAPE.test(v))
  )
}
