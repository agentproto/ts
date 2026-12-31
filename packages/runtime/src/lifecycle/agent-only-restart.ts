/**
 * A trusted, in-process mark for a restart that may only bring an agent session back. The owner's page sets it around its own dispatch; it is never
 * read from an argument, a header or anything a caller sends, and it ends with the call. A restart without it is unchanged.
 */

import { AsyncLocalStorage } from "node:async_hooks"

const agentOnly = new AsyncLocalStorage<true>()

export function runAgentSessionsOnly<T>(run: () => T): T {
  return agentOnly.run(true, run)
}

export function agentSessionsOnly(): boolean {
  return agentOnly.getStore() === true
}

/** What the restart tool answers when the mark is set and the restart would not bring back an agent session. */
export const AGENT_ONLY_RESTART_REFUSAL = "session_restart: from this page only an agent session is restarted; a terminal is started in the paired browser or on the computer."
