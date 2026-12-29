/**
 * What an agent is told when an imported MCP server is not connected: which
 * server, and what to do about it. The agent cannot connect a service itself
 * (a person has to sign in and approve), so the sentence tells it to ask.
 */

export interface AuthRequiredHint {
  /** The import's alias, as `mcp_login_start` takes it. */
  alias: string
  /** One sentence the agent can follow and relay. */
  action: string
}

export function authRequiredHint(alias: string): AuthRequiredHint {
  return {
    alias,
    action:
      `Ask the person to connect "${alias}": call mcp_login_start {"alias":"${alias}"} and give them the ` +
      `authorization link it returns, then call mcp_login_complete with the loginId. Do not retry the call until it reports "connected".`,
  }
}

/** True for the messages a connection error carries when the server wants a sign-in. */
export function looksLikeAuthFailure(message: string): boolean {
  return /oauth login required|\b401\b|unauthori[sz]ed/i.test(message)
}
