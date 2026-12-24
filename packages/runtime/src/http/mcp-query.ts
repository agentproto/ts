/** Query parameters of an `/mcp` URL that name the connecting client, moved out of `http-server.ts`. */

/** The `origin` query param: the connecting client's source label
 *  (cowork/vscode/codex/cron). A non-session bridge client that omits a
 *  `?callerSessionId=` still names itself here, so a spawn it makes is
 *  stamped with an origin instead of landing as a bare root. */
export function parseOriginQuery(url: string): string | undefined {
  const qIdx = url.indexOf("?")
  if (qIdx === -1) return undefined
  const raw = new URLSearchParams(url.slice(qIdx + 1)).get("origin")
  return raw && raw.length > 0 ? raw : undefined
}

/** The `surface` query param, see `RuntimeHttpServerOptions.mcpServerFactory`'s doc. */
export function parseSurfaceQuery(url: string): string | undefined {
  const qIdx = url.indexOf("?")
  if (qIdx === -1) return undefined
  const raw = new URLSearchParams(url.slice(qIdx + 1)).get("surface")
  return raw && raw.length > 0 ? raw : undefined
}

/** `?host=<label>`: the connecting client's product (`claude-desktop`, `claude-cli`).
 *  Present only on connections the daemon did not spawn, so an unknown
 *  `callerSessionId` can register as an `external` session. */
export function parseHostQuery(url: string): string | undefined {
  const qIdx = url.indexOf("?")
  if (qIdx === -1) return undefined
  const raw = new URLSearchParams(url.slice(qIdx + 1)).get("host")
  return raw && /^[A-Za-z0-9._-]{1,64}$/.test(raw) ? raw : undefined
}
