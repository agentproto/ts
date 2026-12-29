/**
 * Per-home credential slots.
 *
 * `AGENTPROTO_HOME` isolates the profile metadata, but the OS credential store
 * (macOS Keychain, Linux Secret Service) is shared by every home of the same
 * user. Without a scope, two homes address the same item for the same slot name.
 *
 * The default home (`~/.agentproto`) keeps the bare slot names, so nothing an
 * existing install stored moves. Any other home gets its own service names:
 * `<service>.home-<hash>`, where `<hash>` is a stable, non-secret digest of the
 * home's real path.
 */

import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

/** The real path of `p`, resolving as much of it as exists (the directory may
 *  not have been created yet) so the digest does not change once it is. */
function stablePath(p: string): string {
  const absolute = resolve(p)
  const tail: string[] = []
  let cur = absolute
  for (;;) {
    try {
      return join(realpathSync.native(cur), ...tail)
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return absolute
      tail.unshift(basename(cur))
      cur = parent
    }
  }
}

/** The scope suffix of the current home, or `undefined` for the default home. */
export function homeScopeSuffix(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const configured = env.AGENTPROTO_HOME
  if (!configured?.trim()) return undefined
  const home = stablePath(configured)
  if (home === stablePath(join(homedir(), ".agentproto"))) return undefined
  return `home-${createHash("sha256").update(home, "utf8").digest("hex").slice(0, 12)}`
}

/** The service name this home uses for `service`: unchanged in the default home. */
export function scopedService(service: string, env: NodeJS.ProcessEnv = process.env): string {
  const suffix = homeScopeSuffix(env)
  return suffix === undefined ? service : `${service}.${suffix}`
}
