/**
 * Where a hermes session keeps its state.
 *
 * Every hermes session agentproto spawns runs in a private `HERMES_HOME`: the
 * session's `adapterConfigDir` (see `isolate` in the harness's `stateHome`). A
 * hermes started any other way, or by a daemon from before that, uses the
 * operator's own home.
 */

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** Whether `configDir` is the home this session's hermes ran in. False for a
 *  session older than private homes: the dir exists, its state is elsewhere. */
export function isHermesSessionHome(configDir: string): boolean {
  return existsSync(join(configDir, "state.db"))
}

export function hermesStateDbPath(configDir?: string): string {
  return configDir && isHermesSessionHome(configDir)
    ? join(configDir, "state.db")
    : join(homedir(), ".hermes", "state.db")
}
