/**
 * A home of its own for a suite that starts a daemon, and a guard that fails the suite if it ever resolves the home of the
 * machine it started on.
 *
 * The shared setup already gives every test a temporary `$HOME`, but a suite that does its work in `beforeAll` runs
 * before that hook, and a suite that repoints `$HOME` itself can slip past it just as easily. A daemon started in such a
 * moment reads the operator's real `~/.agentproto`: its configuration, its stored credentials, its rules. That is how a
 * test run can look at real settings — and, where a channel is configured, talk to the outside world.
 *
 * So the suites that boot a daemon call this themselves, in the hook that does the booting, and it refuses to return a
 * home outside the platform's temporary directory. It is deliberately not in the shared setup: a hook that reads the home
 * before a suite's own fixture exists is the very thing that must not be trusted.
 */

import { mkdtemp, rm } from "node:fs/promises"
import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { agentprotoHome } from "../../agentproto-home.js"

export interface TempHome {
  /** The `$HOME` this suite now has. */
  readonly path: string
  /** The agentproto home that follows from it: under `path`, never the machine's own. */
  readonly agentprotoHome: string
  /** Put back what the process had, and remove the directory. */
  restore(): Promise<void>
}

/**
 * Point `$HOME` and `$AGENTPROTO_HOME` at a fresh temporary directory, and check that the daemon will agree: the resolved
 * home must live under it. Throws rather than returning a home that is not temporary — a suite that would read the
 * machine's own state fails here, before it starts anything.
 */
export async function useTempHome(prefix = "agentproto-suite-home-"): Promise<TempHome> {
  const before = { HOME: process.env.HOME, AGENTPROTO_HOME: process.env.AGENTPROTO_HOME }
  const path = await mkdtemp(join(tmpdir(), prefix))
  // A temporary root can be spelled two ways on a platform that links it (a symlinked `/tmp`, a firmlinked volume): the
  // real path is what a resolved home will start with.
  const real = realpathSync(path)
  process.env.HOME = path
  process.env.AGENTPROTO_HOME = join(path, ".agentproto")
  const resolved = agentprotoHome()
  const inside = (root: string): boolean => resolved === root || resolved.startsWith(root.endsWith("/") ? root : `${root}/`)
  if (!inside(path) && !inside(real)) {
    await rm(path, { recursive: true, force: true })
    if (before.HOME === undefined) delete process.env.HOME
    else process.env.HOME = before.HOME
    if (before.AGENTPROTO_HOME === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = before.AGENTPROTO_HOME
    throw new Error(
      `a suite resolved the agentproto home outside its temporary directory (${resolved}): ` +
        "it would read (and could write) the state of the machine this run started on",
    )
  }
  return {
    path,
    agentprotoHome: resolved,
    async restore(): Promise<void> {
      if (before.HOME === undefined) delete process.env.HOME
      else process.env.HOME = before.HOME
      if (before.AGENTPROTO_HOME === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = before.AGENTPROTO_HOME
      await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    },
  }
}
