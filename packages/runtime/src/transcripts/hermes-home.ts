/**
 * Where a hermes session keeps its state.
 *
 * Every hermes session agentproto spawns runs in a private `HERMES_HOME`: the
 * session's `adapterConfigDir` (see `isolate` in the harness's `stateHome`). A
 * hermes started any other way, or by a daemon from before that, uses the
 * operator's own home.
 */

import { existsSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { hermesHomeDir } from "@agentproto/auth"

/** Written by the hermes adapter into every home it prepares. Same name as its
 *  `HERMES_SESSION_HOME_MARKER`: the runtime does not depend on adapters. */
const HERMES_SESSION_HOME_MARKER = ".agentproto-hermes-home.json"

/** Whether `configDir` is a home prepared for a hermes session. False for a
 *  session older than private homes: the dir exists, its state is elsewhere. */
export function isHermesSessionHome(configDir: string): boolean {
  return existsSync(join(configDir, HERMES_SESSION_HOME_MARKER))
}

/**
 * Env that runs hermes on a session's private home; empty for any other dir.
 *
 * `HERMES_RUNTIME_DIR` names the operator's tool store by its real path, as the
 * hermes adapter does for the session itself (`toolStoreEnv`). Hermes 1.x
 * fingerprints its shared install with that path: through the home's own link
 * it finds the install outdated and finishes "an interrupted update" first.
 */
export function hermesSessionHomeEnv(configDir: string): Record<string, string> {
  if (!isHermesSessionHome(configDir)) return {}
  const store = join(configDir, "tools")
  const named = process.env.HERMES_RUNTIME_DIR || !existsSync(join(store, "facts.json"))
  return { HERMES_HOME: configDir, ...(named ? {} : { HERMES_RUNTIME_DIR: realpathSync(store) }) }
}

export function hermesStateDbPath(configDir?: string): string {
  const own = configDir !== undefined && isHermesSessionHome(configDir)
  return join(own ? configDir : hermesHomeDir(), "state.db")
}
