/**
 * AIP-53 data plan — where an installed app's durable data (and the
 * daemon-side state-ledger root) live when nothing more specific applies.
 *
 * The data root resolves, strongest first:
 *
 * 1. `apps.dataRoot` in the daemon config (operator-set, hand-edited);
 * 2. the `AGENTPROTO_APP_DATA_ROOT` environment variable;
 * 3. `<daemon dir>/app-data` (`~/.agentproto/app-data`), the same directory
 *    remote installs have defaulted to since the field existed.
 *
 * An app's own directory under the root is `<root>/<encoded id>` — the id
 * percent-encoded so a scoped id (`@scope/name`) stays one path segment,
 * the same spelling the state ledger uses (`defaultAppStateDir`).
 *
 * The per-app override `apps.dataDirs.<appId>` and the state root
 * `apps.stateRoot` are carried here too. All three keys are
 * restart-class, operator-only config — exactly like `apps.readGrants`:
 * hand-edit the config file, restart the daemon; `config_set` never
 * writes them, and an app manifest can never grant itself anything here.
 *
 * The plan is process state, set once at boot from the loaded config
 * (`setAppDataPlan`) — never re-read at call time, matching how the daemon
 * captures restart-class config (see index.ts's boot `daemonConfig`). The
 * offline CLI install path sets it the same way before resolving an
 * install's data dir. Tests (and only tests) reset it with
 * {@link resetAppDataPlan} or point it at a temp dir via the env var.
 */

import type { AppBindPolicy } from "./data-bindings.js"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { APP_DATA_ROOT_SUBDIR, APP_STATE_ROOT_SUBDIR } from "./registry.js"

/** Environment variable backing the data root (level 2 of the plan). */
export const AGENTPROTO_APP_DATA_ROOT_ENV = "AGENTPROTO_APP_DATA_ROOT"

/*
 * Deliberately NOT the shared `ownHome()` / `expandHomePath()`: this
 * module sits in the package's test-setup import chain, so it is evaluated
 * before a suite's own `vi.mock("node:os")`, and a shared module first loaded
 * here would keep the unmocked `homedir` for every other module. Same rule as
 * `agentproto-home.ts` (`$AGENTPROTO_HOME`, else `~/.agentproto`).
 */
const ownHome = (): string => ((process.env.AGENTPROTO_HOME ?? "").trim() !== "" ? resolve(process.env.AGENTPROTO_HOME as string) : join(homedir(), ".agentproto"))

function expandHome(raw: string): string {
  if (raw === "~") return homedir()
  if (raw === "~/.agentproto") return ownHome()
  if (raw.startsWith("~/.agentproto/")) return join(ownHome(), raw.slice("~/.agentproto/".length))
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2))
  return raw
}

/** `~`-expand, then resolve a relative path against the home directory —
 *  the same treatment `memory.root` gets (`setDefaultMemoryRoot`). */
export function expandAppDataPlanPath(raw: string): string {
  const expanded = expandHome(raw)
  return isAbsolute(expanded) ? resolve(expanded) : resolve(join(homedir(), expanded))
}

/** The `apps` config block as far as the data plan reads it. Values are
 *  `unknown` on purpose: this mirrors what a hand-edited config file can
 *  contain, and non-strings are ignored rather than thrown on. */
export interface AppDataPlanApps {
  dataRoot?: unknown
  stateRoot?: unknown
  dataDirs?: unknown
  dataBinds?: unknown
}

let configuredDataBinds: Readonly<Record<string, AppBindPolicy>> | undefined
let configuredDataRoot: string | undefined
let configuredStateRoot: string | undefined
let configuredDataDirs: Record<string, string> | undefined

/** Capture the data plan from the loaded `apps` config block. Called once at
 *  daemon boot (index.ts) and by the offline CLI install path; `undefined`
 *  restores the env-var/default resolution. Non-string values are ignored. */
export function setAppDataPlan(apps: AppDataPlanApps | undefined): void {
  configuredDataBinds = apps?.dataBinds as typeof configuredDataBinds // shape checked by the config schema
  configuredDataRoot =
    typeof apps?.dataRoot === "string" && apps.dataRoot.trim() !== ""
      ? expandAppDataPlanPath(apps.dataRoot)
      : undefined
  configuredStateRoot =
    typeof apps?.stateRoot === "string" && apps.stateRoot.trim() !== ""
      ? expandAppDataPlanPath(apps.stateRoot)
      : undefined
  const dirs = apps?.dataDirs
  if (dirs !== null && typeof dirs === "object" && !Array.isArray(dirs)) {
    const out: Record<string, string> = {}
    for (const [appId, path] of Object.entries(dirs)) {
      if (typeof path === "string" && path.trim() !== "") out[appId] = expandAppDataPlanPath(path)
    }
    configuredDataDirs = Object.keys(out).length > 0 ? out : undefined
  } else {
    configuredDataDirs = undefined
  }
}

/** Test seam: forget everything `setAppDataPlan` captured. */
export function resetAppDataPlan(): void {
  configuredDataBinds = undefined
  configuredDataRoot = undefined
  configuredStateRoot = undefined
  configuredDataDirs = undefined
}

/** The daemon's OWN default data root - `<homedir>/.agentproto/app-data`,
 *  on the internal disk the daemon owns rather than an operator volume. The
 *  availability guard treats this one root as pre-existing when it carries no
 *  marker (AIP-53 amendment: existing installs keep working), so the value is
 *  exposed rather than only inlined in {@link appDataPlanRoot}. */
export function defaultAppDataRoot(): string {
  return join(ownHome(), APP_DATA_ROOT_SUBDIR)
}

/** The daemon's OWN default state root - `<homedir>/.agentproto/app-state`,
 *  the directory next to `apps.json` that `createAppRegistry` assigns when
 *  `apps.stateRoot` is unset. Like {@link defaultAppDataRoot}, the
 *  availability guard exempts this root from the marker requirement. */
export function defaultAppStateRoot(): string {
  return join(ownHome(), APP_STATE_ROOT_SUBDIR)
}

/** Whether the effective data root is still the daemon's built-in default -
 *  i.e. the operator configured neither `apps.dataRoot` nor the
 *  `AGENTPROTO_APP_DATA_ROOT` env var. Only that case may fall back to the
 *  legacy (unmarked) behaviour for the default root. */
export function isDefaultAppDataRootPlan(): boolean {
  if (configuredDataRoot !== undefined) return false
  const env = process.env[AGENTPROTO_APP_DATA_ROOT_ENV]
  return env === undefined || env.trim() === ""
}

/** Whether the effective state root is still the built-in default - the
 *  operator configured no `apps.stateRoot`. */
export function isDefaultAppStateRootPlan(): boolean {
  return configuredStateRoot === undefined
}

/** The global data root: `apps.dataRoot`, else `AGENTPROTO_APP_DATA_ROOT`,
 *  else `<daemon dir>/app-data`. A relative value (config or env var alike)
 *  resolves against the home directory, never the process cwd — the daemon
 *  may be launched from anywhere. */
export function appDataPlanRoot(): string {
  if (configuredDataRoot !== undefined) return configuredDataRoot
  const env = process.env[AGENTPROTO_APP_DATA_ROOT_ENV]
  if (env !== undefined && env.trim() !== "") return expandAppDataPlanPath(env)
  return defaultAppDataRoot()
}

/** An app's default data dir under the global root: `<root>/<encoded id>`. */
export function appDataPlanDir(appId: string): string {
  return join(appDataPlanRoot(), encodeURIComponent(appId))
}

/** The operator's per-app override (`apps.dataDirs.<appId>`), already
 *  `~`-expanded and absolute. Undefined when the config sets none. */
export function configuredAppDataDir(appId: string): string | undefined {
  return configuredDataDirs?.[appId]
}

/** Every configured per-app override (`apps.dataDirs`), already
 *  `~`-expanded and absolute — a copy, so a caller cannot mutate the plan.
 *  Empty when the config sets none. The config-load audit re-checks each
 *  entry against the forbidden-locations control
 *  (app-data-location.ts). */
export function configuredAppDataDirs(): Record<string, string> {
  return { ...(configuredDataDirs ?? {}) }
}

/** The configured state root (`apps.stateRoot`), `~`-expanded and absolute.
 *  Undefined when the config sets none — callers then default to
 *  `<daemon dir>/app-state` next to `apps.json`. */
export function configuredAppStateRoot(): string | undefined {
  return configuredStateRoot
}

export function configuredAppBinds(appId: string): AppBindPolicy | undefined {
  return configuredDataBinds && Object.hasOwn(configuredDataBinds, appId) ? configuredDataBinds[appId] : undefined
}
