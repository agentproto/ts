/**
 * Which bearer token the driver uses for the daemon it started.
 *
 * The daemon answers /health before it writes its files, so a file can still be a previous daemon's: an entry is only read when its pid is alive
 * and it names this port, and the caller keeps waiting (within its own limit) until one qualifies. The daemon's own entry
 * (`<home>/daemons/<port>.json`) comes first; the workspace `runtime.json` is the fallback of an older daemon that still writes the token there.
 */
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

function defaultIsPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === "EPERM"
  }
}

/** `<home>/daemons`, computed from the environment the daemon is started with (`AGENTPROTO_HOME`, else `HOME`), not the driver's own. */
export function registryDirFor(daemonEnv) {
  const own = daemonEnv.AGENTPROTO_HOME
  if (own !== undefined && own.trim() !== "") return join(own, "daemons")
  const home = daemonEnv.HOME !== undefined && daemonEnv.HOME.trim() !== "" ? daemonEnv.HOME : homedir()
  return join(home, ".agentproto", "daemons")
}

async function tokenOf(path, port, isPidAlive, expectedPid) {
  let meta
  try {
    meta = JSON.parse(await readFile(path, "utf8"))
  } catch {
    return null // missing, or still being written
  }
  if (typeof meta?.token !== "string" || meta.token === "") return null
  if (meta.port !== undefined && Number(meta.port) !== Number(port)) return null
  if (typeof meta.pid === "number" && !isPidAlive(meta.pid)) return null
  // The process this caller started is the one that wrote the file (the daemon serves in the process it was started as): an older entry of a reused pid is not.
  if (expectedPid !== undefined && meta.pid !== expectedPid) return null
  return meta.token
}

/** The token of the daemon on `port`, or null while no file holds a valid one. */
export async function pickDaemonToken({ port, registryDir, runtimeJsonPath, isPidAlive = defaultIsPidAlive, expectedPid }) {
  for (const path of [join(registryDir, `${port}.json`), runtimeJsonPath]) {
    const token = await tokenOf(path, port, isPidAlive, expectedPid)
    if (token) return token
  }
  return null
}
