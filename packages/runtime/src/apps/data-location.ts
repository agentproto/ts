/**
 * AIP-53 forbidden locations — the single location control every app data
 * dir placement goes through. A resolved dir is refused, whatever level of
 * the data plan produced it, when — after symbolic links are resolved — it
 * holds or contains the host's access records or configuration, or is inside the app's code dir, inside a git working tree (a `.git` file
 * or directory at an ancestor), or inside a temporary directory. The same
 * control applies to the global data root, the state root and any state
 * dir.
 *
 * It runs in exactly two places, never per start: when an install (and, in
 * the future, a relocation) resolves a data dir — {@link checkDataLocation}
 * behind `resolveInstallDataDir`, which names the violated rule in its
 * refusal — and when the host loads its configuration —
 * {@link auditAppDataLocations}, which re-checks every configured root and
 * every `apps.dataDirs` entry, and audits every installed app's recorded
 * data and state dirs. A pre-control install that sits in a forbidden
 * location is NOT broken by the audit: it keeps running, reported as a
 * `data-location-unsafe` registry issue (visible in `app_list` and
 * `daemon_health`) until a relocation moves it out.
 */

import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { existsSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { ProtectedPathError, refuseProtectedPath } from "../access/protected-files.js"
import { appDataPlanRoot, configuredAppDataDirs, configuredAppStateRoot } from "./data-plan.js"
import type { AppRegistry, AppRegistryIssue } from "./registry.js"

/** The rule a forbidden location violated, as the refusal names it. */
export type DataLocationRule = "access-records" | "app-code-dir" | "git-worktree" | "temp-dir"

/** What {@link checkDataLocation} says about one path. */
export type DataLocationCheck =
  | { ok: true }
  | { ok: false; rule: DataLocationRule; message: string }

/** The platform's temporary trees, compared after realpath like the checked
 *  path: macOS resolves `/tmp` to `/private/tmp` and `os.tmpdir()` to
 *  `/private/var/folders/...`, so the list carries both spellings. */
const defaultTempRoots = (): readonly string[] => ["/tmp", "/private/tmp", "/var/folders", tmpdir()]

// The temp-roots state lives on `globalThis` under a `Symbol.for` key, not
// in a module binding, for the same reason first-party-modules.ts keeps its
// registry there: the CLI resolves this package's built dist, where tsup
// bundles a copy of this module into every entry that imports it
// (`splitting: false`), so a module-level binding would hand each copy its
// own state and {@link setDataLocationTempRoots} would only reach one of
// them. A Symbol.for key is process-wide.
const TEMP_ROOTS_SLOT = Symbol.for("agentproto.appDataLocationTempRoots")
const tempRootsSlot = globalThis as Record<symbol, readonly string[] | undefined>

function currentTempRoots(): readonly string[] {
  return tempRootsSlot[TEMP_ROOTS_SLOT] ?? defaultTempRoots()
}

/** Test seam: replace the temporary roots the control refuses (a hermetic
 *  test fixture lives under `os.tmpdir()`, exactly what the default list
 *  refuses — so a test suite points the control at its own scratch tree
 *  instead, and a refusal test at the roots it wants refused). `undefined`
 *  restores the platform defaults. Only tests call this. */
export function setDataLocationTempRoots(roots: readonly string[] | undefined): void {
  tempRootsSlot[TEMP_ROOTS_SLOT] = roots === undefined ? undefined : [...roots]
}

/** `path` equals `root` or is strictly below it (both already realpath'd).
 *  The escape check is separator-aware (`..` + `path.sep`): `path.relative`
 *  yields platform separators, and a POSIX-only `"../"` test would read a
 *  win32 `..\sibling` as inside. */
function atOrInside(path: string, root: string): boolean {
  const rel = relative(root, path)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** Resolve `p` through symbolic links. A data dir need not exist yet (it is
 *  created on first write), so the deepest existing ancestor is resolved and
 *  the missing tail kept verbatim — a symlink that already points into a
 *  forbidden tree is caught, a symlink planted later is caught by the next
 *  config-load audit. */
async function realpathBestEffort(p: string): Promise<string> {
  const abs = resolve(p)
  try {
    return await realpath(abs)
  } catch {
    let probe = dirname(abs)
    for (;;) {
      try {
        return join(await realpath(probe), relative(probe, abs))
      } catch {
        const parent = dirname(probe)
        if (parent === probe) return abs
        probe = parent
      }
    }
  }
}

/** The nearest ancestor of `p` (itself included) that holds a `.git` — a
 *  linked worktree carries a `.git` FILE, a main checkout a `.git`
 *  DIRECTORY — or undefined when none does. */
function gitWorkingTreeRoot(p: string): string | undefined {
  let cur = p
  for (;;) {
    if (existsSync(join(cur, ".git"))) return cur
    const parent = dirname(cur)
    if (parent === cur) return undefined
    cur = parent
  }
}

/** The single forbidden-locations control (see the module doc). `what` names
 *  the path in the refusal ("data dir \"/x\"", "data root \"/x\"", ...); the
 *  returned message names the violated rule, so a refusal is actionable
 *  without a lookup. */
export async function checkDataLocation(
  path: string,
  opts?: { appDir?: string; what?: string },
): Promise<DataLocationCheck> {
  const what = opts?.what ?? `data dir "${path}"`
  try {
    // The app writes everything below its dir, so a dir that contains them is refused too.
    refuseProtectedPath(path, { subtree: true })
  } catch (err) {
    if (!(err instanceof ProtectedPathError)) throw err
    return { ok: false, rule: "access-records", message: `${what} is in a forbidden location: ${err.message}.` }
  }
  const real = await realpathBestEffort(path)
  if (opts?.appDir !== undefined) {
    const realAppDir = await realpathBestEffort(opts.appDir)
    if (atOrInside(real, realAppDir)) {
      return {
        ok: false,
        rule: "app-code-dir",
        message:
          `${what} is in a forbidden location: inside the app's code dir (${opts.appDir}) — ` +
          `a reinstall or unpack replaces that tree, so data must live outside it.`,
      }
    }
  }
  const gitRoot = gitWorkingTreeRoot(real)
  if (gitRoot !== undefined) {
    return {
      ok: false,
      rule: "git-worktree",
      message:
        `${what} is in a forbidden location: inside a git working tree (${gitRoot} holds a .git) — ` +
        `checkouts and worktree cleanup treat untracked files as disposable.`,
    }
  }
  for (const root of currentTempRoots()) {
    if (atOrInside(real, await realpathBestEffort(root))) {
      return {
        ok: false,
        rule: "temp-dir",
        message:
          `${what} is in a forbidden location: inside a temporary directory (${root}) — ` +
          `the OS purges temporary dirs, so data must live somewhere durable.`,
      }
    }
  }
  return { ok: true }
}

/**
 * The config-load half of the control: re-check the effective global data
 * root, the configured state root and every `apps.dataDirs` entry, and audit
 * every installed app's recorded data dir (against its own code dir) and
 * state dir. Called once at daemon boot, right after the registry exists —
 * never per start, and never on the hot path. A refusal here breaks nothing:
 * each finding is reported to the registry as a `data-location-unsafe` issue
 * (visible in `app_list` and `daemon_health`), and a pre-control install
 * keeps running with its alert until a relocation moves it out. Returns the
 * issues it reported.
 */
export async function auditAppDataLocations(
  appRegistry: AppRegistry,
): Promise<readonly AppRegistryIssue[]> {
  const issues: AppRegistryIssue[] = []

  const dataRoot = appDataPlanRoot()
  const rootCheck = await checkDataLocation(dataRoot, { what: `data root "${dataRoot}"` })
  if (!rootCheck.ok) {
    issues.push({ kind: "data-location-unsafe", appId: null, dir: dataRoot, problems: [rootCheck.message] })
  }

  const stateRoot = configuredAppStateRoot()
  if (stateRoot !== undefined) {
    const stateRootCheck = await checkDataLocation(stateRoot, { what: `state root "${stateRoot}"` })
    if (!stateRootCheck.ok) {
      issues.push({
        kind: "data-location-unsafe",
        appId: null,
        dir: stateRoot,
        problems: [stateRootCheck.message],
      })
    }
  }

  for (const [appId, dir] of Object.entries(configuredAppDataDirs())) {
    const entryCheck = await checkDataLocation(dir, {
      what: `apps.dataDirs.${appId} entry "${dir}"`,
    })
    if (!entryCheck.ok) {
      issues.push({ kind: "data-location-unsafe", appId, dir, problems: [entryCheck.message] })
    }
  }

  for (const app of appRegistry.listApps()) {
    const problems: string[] = []
    let firstOffending: string | null = null
    if (app.dataDir !== undefined) {
      const dataCheck = await checkDataLocation(app.dataDir, { appDir: app.dir })
      if (!dataCheck.ok) {
        problems.push(dataCheck.message)
        if (firstOffending === null) firstOffending = app.dataDir
      }
    }
    if (app.stateDir !== undefined) {
      const stateCheck = await checkDataLocation(app.stateDir, {
        what: `state dir "${app.stateDir}"`,
      })
      if (!stateCheck.ok) {
        problems.push(stateCheck.message)
        if (firstOffending === null) firstOffending = app.stateDir
      }
    }
    if (problems.length > 0) {
      issues.push({
        kind: "data-location-unsafe",
        appId: app.appId,
        // The offending path, per AppRegistryIssue's contract — the state
        // dir when it alone is unsafe, not the (clean) data dir.
        dir: firstOffending,
        problems,
      })
    }
  }

  appRegistry.setDataLocationIssues(issues)
  return issues
}
