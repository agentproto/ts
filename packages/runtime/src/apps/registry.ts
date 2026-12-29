/**
 * Persisted installed-app + app-run state for the `app_*` daemon verbs
 * (app-tools.ts). Mirrors workflow-runner.ts's persistence pattern exactly:
 * an in-memory store, write-tmp + rename on every mutation, and persistence
 * OFF by default so unit tests never touch ~/.agentproto/.
 */

import type { AppDataBind } from "@agentproto/app"
import { canonicalAppId } from "@agentproto/apps"
import { OWN_ORIGIN_PANEL_APPS } from "./builtin-apps.js"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"
import { join, dirname, resolve } from "node:path"
import { mkdirSync, readFileSync, existsSync, writeFileSync, renameSync } from "node:fs"
import type { AppApprovalsDecl, AppEventDecl, AppExposes, AppModuleBinding, AppModuleSlot, AppRequirement, OpenAIAppUiExtension } from "@agentproto/app"

/** A ref pair as materialized by `@agentproto/app`'s `emit` — an
 *  agent/workflow id plus the absolute path to its manifest on disk. */
export interface InstalledAppRef {
  readonly id: string
  readonly path: string
}

/** The catalog an app was installed from (`app_install {catalogUrl}`):
 *  `app_updates` / `app_resync` follow THAT catalog's entry for `appId`,
 *  never another source's. */
export interface AppCatalogRef {
  url: string
  appId: string
}

/** Where an installed app came from — the pin `app_resync` compares against.
 *  Absent on a record (legacy / `{dir}` install) means `{ kind: "local" }`. */
export type AppSource =
  | { kind: "local" }
  | { kind: "git"; url: string; ref?: string; sha: string; subdir?: string; catalogId?: AppCatalogRef }
  | { kind: "agentapp"; url: string; sha256: string; version: string; size?: number; catalogId?: AppCatalogRef }

/** Noted on an app installed under a license; the entitlement itself is kept
 *  apart (`apps/entitled/store.ts`) and stays when the app is uninstalled. */
export interface InstalledAppLicense {
  readonly licenseId: string
  /** The editions the installed package accepts. Absent: any. */
  readonly editions?: readonly string[]
  /** Where the app is sold, to say so without the catalog. */
  readonly purchaseUrl?: string
}

export interface InstalledApp {
  readonly appId: string
  readonly dir: string
  /** Provenance of a remote install (git URL / `.agentapp`), set by
   *  `app_install {url}` / `{file}` and kept current by `app_resync`.
   *  Absent = local dir install. */
  readonly source?: AppSource
  readonly license?: InstalledAppLicense
  /** Absolute root of the app's durable data (the `app_data_*` plane).
   *  Resolved once at install time by `performInstall` — explicit
   *  `app_install {dataDir}` > the operator's `apps.dataDirs.<appId>` >
   *  the record's previous `dataDir` > the data plan's
   *  `<data root>/<encoded appId>` (app-data-plan.ts). Absent only on
   *  records written before the field existed; `appDataDir()` in
   *  app-data.ts resolves those by the same data plan. Keeping it distinct
   *  from `dir` is what lets multi-GB generated output live outside the
   *  app's source tree. */
  readonly dataDir?: string
  /** mtime (ms) of the APP.md this record was written from: a later, different mtime means the manifest changed in place
   *  (`local-resync.ts`). Absent on records written before the field existed. */
  readonly manifestMtimeMs?: number
  readonly dataBinds?: readonly AppDataBind[]
  readonly dataBindFingerprints?: Readonly<Record<string, string>>
  /** Config pair declared by APP.md `data.config` (canonical AIP-53 shape):
   *  `example` is the tracked example in the code dir, `file` is the real
   *  config resolved in the data dir and seeded from the example on first
   *  initialization. Absent = the app declares no config file. */
  readonly dataConfig?: { readonly example: string; readonly file: string }
  /** Absolute dir of the app's daemon-owned state ledger
   *  (`<stateDir>/events.jsonl`, app-state.ts). Assigned by a PERSISTING
   *  registry to `<daemon state dir>/app-state/<encoded appId>` (next to
   *  `apps.json`), so a runner-written ledger never lands in the app's
   *  source tree — a workflow-only app installed from a checkout has no
   *  business growing a `data/` folder there. Absent on a non-persisting
   *  (test) registry; `appStateEventsPath()` then falls back to
   *  `<dataDir>/state/events.jsonl`, the pre-`stateDir` location. */
  readonly stateDir?: string
  /** Identity of the data root the app was FIRST INITIALIZED under (AIP-53
   *  markers, app-data-markers.ts): the `id` read in the root marker at the
   *  app's first initialization, when the app marker
   *  `.agentproto-app-data.json` was written into its data dir. The field's
   *  presence IS the "ever initialized" flag the availability guard
   *  (app-data.ts) reads - it is what tells "never initialized" apart from
   *  "data gone" while the volume is absent: this record lives on the
   *  daemon's own disk, the volume may not. Kept across a reinstall
   *  (`upsertApp` preserves it like `stateDir`); a data dir still under the
   *  app's code dir (pre-amendment, pending relocation) never had a root
   *  and stays undefined. */
  readonly dataRootId?: string
  /** Same as `dataRootId`, for the app's STATE root - recorded at the first
   *  guarded state-ledger write (the state dir carries no app marker, so
   *  its root identity is the only thing to compare at the next guard). */
  readonly stateRootId?: string
  /** The data dir a completed relocation moved the app OUT OF (AIP-53
   *  Relocation): recorded on the switch, together with {@link dataDir},
   *  and the target of `--rollback` until it is cleared by a rollback or a
   *  later relocation. Absent when the app never moved. */
  readonly previousDataDir?: string
  /** Same as {@link previousDataDir}, for the state dir (one relocation
   *  moves the pair together). */
  readonly previousStateDir?: string
  readonly version?: string
  readonly name?: string
  readonly description?: string
  readonly agents: readonly InstalledAppRef[]
  readonly workflows: readonly InstalledAppRef[]
  /** The digest of each declared workflow as it loaded at install, by absolute path (`apps/install/workflow-digest.ts`): only a
   *  workflow that still has it runs as one the app declares. Absent on records written before the field existed. */
  readonly workflowDigests?: Readonly<Record<string, string>>
  /** Agent-declared (AIP-14) tool refs — the adapter's business, never
   *  validated at install time. Surfaced for visibility only. */
  readonly unvalidatedAgentTools: readonly string[]
  /** Flat app-id dependency list (both `requires` forms) — the field existing
   *  registry files on disk already carry. `app_apply`/`app_unapply`'s
   *  depended-on check reads it. */
  readonly requires?: readonly string[]
  /** Per-dependency declarations in normalized object form (bare ids become
   *  `{ id }`) — the consumer's `version` range and callable-`workflows`
   *  allowlist that `app_call` and `app_apply`'s version check enforce.
   *  Absent on records written before the field existed; those keep working
   *  via `requires` alone (dependency checks) but declare no call surface. */
  readonly requiresApps?: readonly AppRequirement[]
  /** `requires.agentproto`: the oldest agentproto release the app runs on
   *  (`apps/install/minimum-release.ts`). Absent = no minimum. */
  readonly requiresAgentproto?: string
  /** The app's `exposes` block — the surface OTHER apps may consume:
   *  `workflows` ids are what a consumer's `requires.apps[].workflows` may
   *  name and what `app_call` checks against. Absent = exposes nothing. */
  readonly exposes?: AppExposes
  /** The app's `access` statement (AIP-53): `remote: false` keeps it off paired devices. */
  readonly access?: { readonly remote?: boolean }
  /** Routines the app declared in APP.md `routines:` (`path` absolute). The routine
   *  registrar registers them, disabled, under this app (host id `<appId>/<id>`). */
  readonly routines?: readonly InstalledAppRef[]
  /** What a person chose for each app routine (by entry id). Absent = disabled. Lives with
   *  the record, so it goes away with the app and survives restarts. */
  readonly routineState?: Readonly<Record<string, { readonly enabled: boolean }>>
  /** Events the app declared in APP.md `events:` (what its imported MCP server may emit). */
  readonly events?: readonly AppEventDecl[]
  /** What the app declared in APP.md `approvals:` about its own approval requests. */
  readonly approvals?: AppApprovalsDecl
  /** The places the app opened for modules in APP.md `moduleSlots:` (AIP-53). */
  readonly moduleSlots?: readonly AppModuleSlot[]
  /** The slots of other apps this app fills, from APP.md `moduleOf:` (AIP-53). */
  readonly moduleOf?: readonly AppModuleBinding[]
  readonly ui?: {
    readonly path: string
    readonly title?: string
    readonly description?: string
    readonly tools?: readonly string[]
    /** `ui.pageTools`: bundled tools only this app's page may call (see apps/page-only). */
    readonly pageTools?: readonly string[]
    /** `ui.hidden`: the app is left out of the panel launcher (still
     *  installed, still listed by `app_list`). Absent = listed. */
    readonly hidden?: boolean
    /** `ui.crossApp`: tools of other apps this screen may call through the
     *  bridge's `callAppTool`. Nothing here reaches the app's agent. */
    readonly crossApp?: readonly { readonly app: string; readonly tools: readonly string[] }[]
    /** `ui.remote`: what the owner may do with this app from a messaging client (AIP-53). `open` lists writes the app opens, `close` reads it
     *  closes (it wins), `page` is the landing sub-path. Absent = reads only. */
    readonly remote?: { readonly open?: readonly string[]; readonly close?: readonly string[]; readonly page?: string }
    /** AIP-53 link-token scoping (app-link-token.ts): argument-level
     *  refinement of `tools`, keyed by tool id, enforced only for calls
     *  made under a valid scoped link/session token. See
     *  `@agentproto/app`'s `AppUiDefinition.toolScope` for the full
     *  contract — carried here verbatim from `installed.ui.toolScope` at
     *  install time. */
    readonly toolScope?: Readonly<Record<string, Readonly<Record<string, string>>>>
    readonly csp?: {
      readonly connectDomains?: readonly string[]
      readonly resourceDomains?: readonly string[]
      readonly frameDomains?: readonly string[]
    }
    /** How to (re)build `path` when it's missing or older than its
     *  declared sources — see `app-ui-build.ts`'s `ensureAppUiBuilt`, the
     *  only reader of this field. Absent means "committed bundle, never
     *  built by the daemon", today's behavior. */
    readonly build?: {
      readonly command: string
      readonly cwd?: string
      readonly sources?: readonly string[]
    }
    /** `ui.install` (AIP-53 "Installable UI"), carried verbatim by
     *  `performInstall`; read by app-ui-install.ts. Absent = host defaults. */
    readonly install?: {
      readonly shortName?: string
      readonly themeColor?: string
      readonly backgroundColor?: string
      readonly display?: "standalone" | "minimal-ui" | "browser"
      readonly icons?: readonly { readonly path: string; readonly sizes?: string; readonly purpose?: "any" | "maskable" | "monochrome" }[]
    }
    /** Namespaced OpenAI MCP-extensions declaration (plan §3.1), carried
     *  structurally from the app's normalized `AppUiDefinition.extensions`
     *  by `performInstall` (app-tools.ts is the ONLY writer; every other
     *  reader treats this as already-validated — validation happened in
     *  app at `defineApp`/load time, install is not a second gate).
     *  Frozen as a plain JSON-safe object so `apps.json` persistence is
     *  byte-stable. Absent ⇒ the app is portable-only. */
    readonly extensions?: {
      readonly openai?: OpenAIAppUiExtension
    }
  }
  /** A persistent HTML dashboard (Cowork artifact) the app ships. `path` is
   *  absolute; `app_artifact_get` reads it back at call time. */
  readonly artifact?: {
    readonly path: string
    readonly title?: string
    readonly description?: string
  }
  /** A Cowork skill directory the app ships. `path` is absolute;
   *  `app_skill_get` reads files back at call time. */
  readonly skill?: {
    readonly path: string
    readonly title?: string
    readonly description?: string
  }
  readonly artifacts?: readonly { readonly type: string; readonly description?: string }[]
  /** Read-only external filesystem roots this app was granted at install
   *  time (AIP-42 `externalReadRoots`), normalized to absolute, `~`-expanded,
   *  existing-directory paths — see `performInstall` in app-tools.ts for the
   *  normalization + existence check. `app_external_list`/`app_external_read`
   *  (app-external.ts) only ever resolve a path under one of these, and only
   *  when the caller's `root` argument exact-string-matches an entry here. */
  readonly externalReadRoots?: readonly string[]
  /** Boundary policy declared by the app (AIP-42 `boundaries`) — see
   *  app-boundary.ts. `enforce: "required"` makes a spawn refuse instead of
   *  warn when the fs zones can't be enforced on the chosen harness. */
  readonly boundaries?: { readonly enforce?: "required" | "best-effort"; readonly hostReads?: readonly string[] }
  readonly dev?: {
    readonly launch: readonly {
      readonly name: string
      readonly runtimeExecutable: string
      readonly runtimeArgs?: readonly string[]
      readonly port?: number
      readonly url?: string
    }[]
  }
  readonly installedAt: string
  readonly updatedAt: string
}

export interface AppRunSession {
  readonly agentId: string
  readonly sessionId: string
  /** Set when the app imposed no harness: the one the runtime chose for this
   *  session, and why (`present-agent.ts`). */
  readonly harness?: string
  readonly harnessReason?: string
}

export interface AppRun {
  readonly appRunId: string
  readonly appId: string
  readonly sessions: AppRunSession[]
  /** The agents a background sequence was asked to run, in order. While it has
   *  more entries than `sessions`, some agent has not been started. */
  readonly sequence?: readonly string[]
  readonly startedAt: string
  /**
   * AIP-58 §2 state machine, applied to an app run: `running` is the stored
   * default; `succeeded` once every session's turn ended without error AND
   * every workflow run this app run owns is itself terminal, `failed` on a
   * session/workflow-run error (or an unresolvable "0 live sessions, no
   * clean signal" zombie — see `errorCode: "orphaned"`), `cancelled` on
   * `app_stop`. Mirrored from `app_run`'s adapter/harness pass-through (A)
   * so it stays observable through `app_status`/`app_list` even after the
   * run's sessions have all ended.
   */
  status: "running" | "succeeded" | "failed" | "cancelled"
  endedAt?: string
  /** Set when `status === "failed"` — mirrors `WorkflowRun.error`. */
  error?: string
  /** AIP-58 §10 error code for `error`, when the failure has one — today
   *  only the orphan sweep sets this (`"orphaned"`). */
  errorCode?: string
  /** Adapter slug the run's sessions were spawned under: the caller-given
   *  adapter, else the first agent's resolved one (see `app_run` in
   *  app-tools.ts). */
  readonly adapter?: string
  /** Canonical harness slug (defaults to `adapter` when unset). */
  readonly harness?: string
  /** Model id passed through to each spawned session, if any. */
  readonly model?: string
}

export interface AppliedMount {
  readonly scopeId: string
  readonly appId: string
  readonly appliedAt: string
}

interface AppRegistryState {
  apps: InstalledApp[]
  runs: AppRun[]
  applied: AppliedMount[]
}

/** A persisted app record that did not load clean. `dropped` records were
 *  unusable (no `appId`/`dir`) and are not in the registry; `incomplete`
 *  records were kept with the missing fields defaulted, and are cleared once
 *  the app is reinstalled (`upsertApp`) — the daemon does that on its own
 *  from the app's dir (`repairIncompleteApps`, app-tools.ts). `dir-missing`
 *  is computed live on every `listIssues()` call: an installed app whose
 *  `dir` no longer exists on disk (e.g. installed from a worktree that was
 *  later removed), so its agents and workflows cannot load until it is
 *  reinstalled from a live checkout. A `dir-missing` record the daemon
 *  healed on its own is no longer an issue; the repair is reported apart,
 *  as an {@link AppRegistryRepair}. `data-location-unsafe` is reported by the
 *  config-load audit (`auditAppDataLocations`, app-data-location.ts): the
 *  app's recorded `dataDir`/`stateDir` (or a configured root / `apps.dataDirs`
 *  entry, `appId` null then) sits in an AIP-53 forbidden location — under the
 *  app's code dir, inside a git working tree or inside a temporary
 *  directory. It never blocks anything: the app keeps running, with the
 *  alert, until a relocation moves it out. Only a SUCCESSFUL reinstall
 *  clears it: the install-time control re-runs on the recorded path too,
 *  so a bare reinstall of a pre-control install is itself refused — the
 *  record and its alert stand until the data is relocated or an explicit
 *  clean `dataDir` is given. In that kind `dir` carries the offending
 *  data/state path, not the code dir. `data-unavailable` / `data-missing`
 *  are reported by the availability audit (`auditAppDataAvailability`,
 *  app-data.ts): the app's data root carries no marker (or a marker naming a
 *  different root id than the one recorded), or the root is available but an
 *  initialized app's data directory or its app marker is gone. Like the
 *  location audit they never block anything on their own: the per-call
 *  availability guard (`assertAppDataAvailable`, app-data.ts) is the
 *  refusal, the issue is the visible report in `app_list` and
 *  `daemon_health`. In `data-unavailable` `dir` carries the data (or state)
 *  dir that resolved without a root; in `data-missing` it carries the
 *  initialized app's missing data dir. */
export interface AppRegistryIssue {
  readonly kind:
    | "dropped"
    | "incomplete"
    | "dir-missing"
    | "data-location-unsafe"
    | "data-unavailable"
    | "data-missing"
  readonly appId: string | null
  readonly dir: string | null
  readonly problems: readonly string[]
}

/** A self-heal the daemon applied: `appId`'s `dir` was missing and was
 *  re-pointed from `from` to `to` (`repairWorktreeMissingApps`,
 *  app-tools.ts). Informational, kept apart from {@link AppRegistryIssue} so
 *  a healed registry does not read as degraded, yet the repair stays visible
 *  (`daemon_health.appRegistryRepairs`, `app_list`'s `registryRepair`). */
export interface AppRegistryRepair {
  readonly kind: "dir-repointed"
  readonly appId: string
  readonly from: string
  readonly to: string
  readonly at: string
}

export interface AppRegistry {
  /** The agentproto release this host counts as when an app declares a
   *  minimum. For a build made from a checkout, the release it is about to
   *  become. Absent = unknown: an app that declares a minimum is refused. */
  readonly hostRelease?: string
  /** Records that loaded partial or malformed, plus installed apps whose
   *  `dir` is gone (see {@link AppRegistryIssue}). */
  listIssues(): AppRegistryIssue[]
  /** Replace the whole `data-location-unsafe` issue set with the findings of
   *  the config-load audit (`auditAppDataLocations`, app-data-location.ts)
   *  — idempotent across re-runs of the audit. Per-app entries are cleared
   *  by `upsertApp`/`removeApp` like every other issue kind. */
  setDataLocationIssues(issues: readonly Omit<AppRegistryIssue, "kind">[]): void
  /** Same as {@link setDataLocationIssues}, for the `data-unavailable` /
   *  `data-missing` set owned by the availability audit
   *  (`auditAppDataAvailability`, app-data.ts): replaced wholesale on each
   *  re-run (boot + the periodic sweep), per-app entries cleared by
   *  `upsertApp`/`removeApp` like every other issue kind. Unlike the
   *  location audit the caller names the kind: one pass reports both. */
  setDataAvailabilityIssues(
    issues: readonly (Omit<AppRegistryIssue, "kind"> & { kind: "data-unavailable" | "data-missing" })[],
  ): void
  /** Upsert ONE app's entry in the availability issue set without touching
   *  any other app's (unlike {@link setDataAvailabilityIssues}, which the
   *  audit uses to replace the whole set). The one immediate reporter is
   *  `performInstall`: an install onto a root with no marker is not fatal,
   *  and the app must show up as `data-unavailable` in `app_list` right
   *  away, not only after the next audit/sweep pass. */
  addDataAvailabilityIssue(
    issue: Omit<AppRegistryIssue, "kind"> & { kind: "data-unavailable" | "data-missing" },
  ): void
  /** Record that `appId`'s data (and/or state) root was verified and the app
   *  is initialized under it: sets `dataRootId` / `stateRootId` (AIP-53
   *  markers) on the record, in place, without disturbing any other field:
   *  the guard's first-initialization path (app-data.ts) is the only caller,
   *  so the "ever initialized" fact and the root identity never diverge.
   *  Returns the updated record, or undefined when no such app is
   *  installed. */
  markAppDataInitialized(
    appId: string,
    ids: { dataRootId?: string; stateRootId?: string },
  ): InstalledApp | undefined
  /** Switch an installed app's data (and state) dir to a relocated location
   *  in ONE atomic persist (AIP-53 Relocation, step 6): sets `dataDir` /
   *  `stateDir` and the `previousDataDir` / `previousStateDir` rollback
   *  anchors, plus the new root identities when the plane moved. Returns
   *  the updated record, or undefined when no such app is installed. */
  applyDataRelocation(
    appId: string,
    next: {
      dataDir: string
      previousDataDir: string
      dataRootId?: string
      stateDir?: string
      previousStateDir?: string
      stateRootId?: string
    },
  ): InstalledApp | undefined
  /** Undo a relocation (`--rollback`): switch the record back to
   *  `previousDataDir` / `previousStateDir`, restore the recorded root ids
   *  the relocation captured, and clear the rollback anchors. Returns the
   *  updated record, or undefined when no relocation is recorded. */
  revertDataRelocation(
    appId: string,
    ids: { dataRootId?: string | null; stateRootId?: string | null },
  ): InstalledApp | undefined
  /** The registry's own `apps.json` path, when it persists — the directory
   *  the relocation lock and its journal live next to. Undefined on a
   *  non-persisting (test) registry. */
  persistPath(): string | undefined
  /** Insert or, keyed by `appId`, fully replace an installed-app record. */
  upsertApp(
    input: Omit<InstalledApp, "installedAt" | "updatedAt">,
  ): InstalledApp
  /** Record (in memory, for `listRepairs`) that `appId`'s `dir` was
   *  re-pointed from `from` to `to` by a self-heal. One per app: a later
   *  repair of the same app replaces the earlier one. */
  recordRepoint(appId: string, from: string, to: string): void
  /** Self-heals applied since the registry loaded (see {@link AppRegistryRepair}). */
  listRepairs(): AppRegistryRepair[]
  getApp(appId: string): InstalledApp | undefined
  listApps(): InstalledApp[]
  /** Result of loading the persisted app IDs at startup. */
  readonly loadStatus: AppRegistryLoadStatus
  /** Includes records held back or dropped during normalization. */
  hasAppRecord(appId: string): boolean
  /** Remove an installed-app record. Returns the removed record, or
   *  undefined if no app with that id was installed. Callers (app_uninstall)
   *  are responsible for checking there's no applied mount / running run
   *  first — this does no such validation itself. */
  removeApp(appId: string): InstalledApp | undefined
  createRun(input: {
    appId: string
    sessions: readonly AppRunSession[]
    sequence?: readonly string[]
    adapter?: string
    harness?: string
    model?: string
  }): AppRun
  /** Append a session spawned after a run was created (used by non-blocking
   *  sequential app runs) and persist the updated run immediately. */
  addRunSession(appRunId: string, session: AppRunSession): AppRun | undefined
  getRun(appRunId: string): AppRun | undefined
  listRuns(): AppRun[]
  /** Mark a run terminal (`endedAt` now, status `opts.status` defaulting to
   *  "cancelled") — the explicit kill path (`app_stop`), the sequential
   *  completion path, and the liveness sweep all route through here. No-op
   *  (returns undefined) for an unknown appRunId. */
  endRun(
    appRunId: string,
    opts?: { status?: "succeeded" | "failed" | "cancelled"; error?: string; errorCode?: string },
  ): AppRun | undefined
  /** Apply an app to a scope (idempotent upsert per scopeId+appId pair). */
  applyApp(input: { scopeId: string; appId: string }): AppliedMount
  /** Remove a scope mount. Returns the removed mount or undefined if not applied. */
  unapplyApp(input: { scopeId: string; appId: string }): AppliedMount | undefined
  /** List applied mounts, optionally filtered by scopeId. */
  listApplied(scopeId?: string): AppliedMount[]
}

// Not the shared `agentprotoHome()`: see the note in app-data-plan.ts (test-setup import chain).
const DEFAULT_PERSIST_PATH = (): string =>
  join((process.env.AGENTPROTO_HOME ?? "").trim() !== "" ? resolve(process.env.AGENTPROTO_HOME as string) : join(homedir(), ".agentproto"), "apps.json")

/** Runs persisted before the AIP-58 §2 status set carry `ended`/`stopped` —
 *  map them onto `succeeded`/`cancelled` so every reader sees one vocabulary. */
function normalizeLegacyRunStatus(run: AppRun): AppRun {
  const status = run.status as string
  if (status === "ended") run.status = "succeeded"
  else if (status === "stopped") run.status = "cancelled"
  return run
}

/** Sub-directory (next to the registry's own `apps.json`) holding every
 *  installed app's state ledger — see `InstalledApp.stateDir`. */
export const APP_STATE_ROOT_SUBDIR = "app-state"

/** Default `stateDir` for `appId` under `stateRoot` — the id is
 *  URI-encoded so a scoped id (`@scope/name`) stays one path segment. */
export function defaultAppStateDir(stateRoot: string, appId: string): string {
  return join(stateRoot, encodeURIComponent(appId))
}

/** Sub-directory (next to the registry's `apps.json` and `apps/`) that is
 *  the default global data root of the AIP-53 data plan
 *  (app-data-plan.ts): `<daemon dir>/app-data`, with each app's directory
 *  `<root>/<encoded appId>`. */
export const APP_DATA_ROOT_SUBDIR = "app-data"

const STRING_ARRAY_FIELDS = ["unvalidatedAgentTools"] as const
const REF_ARRAY_FIELDS = ["agents", "workflows"] as const

/** Coerce one persisted app record into an {@link InstalledApp}. A record from
 *  an older or foreign writer (a bare `{appId, dir, dataDir}`) lacks the
 *  fields every reader dereferences (`workflows`, `agents`, …): default them
 *  rather than let one record throw inside an unrelated workflow run.
 *  Returns `null` when there is no usable `appId`/`dir` to key it by. */
export function normalizeInstalledApp(
  raw: unknown,
): { app: InstalledApp; problems: string[] } | { app: null; problems: string[] } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { app: null, problems: ["record is not an object"] }
  }
  const rec = raw as Record<string, unknown>
  const problems: string[] = []
  if (typeof rec["appId"] !== "string" || rec["appId"] === "") problems.push("missing appId")
  if (typeof rec["dir"] !== "string" || rec["dir"] === "") problems.push("missing dir")
  if (problems.length > 0) return { app: null, problems }

  const out: Record<string, unknown> = { ...rec }
  for (const field of REF_ARRAY_FIELDS) {
    const v = rec[field]
    const valid =
      Array.isArray(v) &&
      v.every(r => typeof r === "object" && r !== null && typeof (r as InstalledAppRef).id === "string" && typeof (r as InstalledAppRef).path === "string")
    if (!valid) {
      problems.push(v === undefined ? `missing ${field}` : `malformed ${field}`)
      out[field] = []
    }
  }
  for (const field of STRING_ARRAY_FIELDS) {
    const v = rec[field]
    if (!Array.isArray(v) || !v.every(x => typeof x === "string")) {
      if (v !== undefined) problems.push(`malformed ${field}`)
      out[field] = []
    }
  }
  const now = new Date().toISOString()
  if (typeof rec["installedAt"] !== "string") out["installedAt"] = now
  if (typeof rec["updatedAt"] !== "string") out["updatedAt"] = out["installedAt"]
  return { app: out as unknown as InstalledApp, problems }
}

type AppRegistryLoadStatus = "parsed" | "missing" | "unreadable"

function loadState(persistPath: string): { status: AppRegistryLoadStatus; state: AppRegistryState } {
  const empty: AppRegistryState = { apps: [], runs: [], applied: [] }
  try {
    const parsed = JSON.parse(readFileSync(persistPath, "utf8")) as Partial<AppRegistryState>
    const apps = Array.isArray(parsed.apps) ? parsed.apps : []
    // Absence is authoritative only if the file names its full set of app
    // IDs. Repairable record fields (such as dir) are checked separately.
    const allAppIdsKnown = Array.isArray(parsed.apps) && apps.every(app =>
      app != null && typeof app.appId === "string" && app.appId.length > 0,
    )
    return {
      status: allAppIdsKnown ? "parsed" : "unreadable",
      state: {
        apps,
        runs: Array.isArray(parsed.runs) ? parsed.runs.map(normalizeLegacyRunStatus) : [],
        applied: Array.isArray(parsed.applied) ? parsed.applied : [],
      },
    }
  } catch (err) {
    return { status: (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable", state: empty }
  }
}

function saveState(state: AppRegistryState, persistPath: string): void {
  try {
    mkdirSync(dirname(persistPath), { recursive: true })
    const tmp = `${persistPath}.tmp.${process.pid}`
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8")
    renameSync(tmp, persistPath)
  } catch {
    // Best-effort — a write failure must not crash the daemon.
  }
}

export function createAppRegistry(opts?: {
  persistPath?: string
  persist?: boolean
  /** Root for every app's state ledger (`<stateRoot>/<encoded appId>`) —
   *  the daemon passes its configured `apps.stateRoot`, defaulting to
   *  `<daemon dir>/app-state` next to `apps.json`. Absent on a
   *  non-persisting (test) registry: `stateDir` stays unset so ledgers
   *  keep falling back under the app's dataDir. */
  stateRoot?: string
  /** See {@link AppRegistry.hostRelease}. */
  hostRelease?: string
}): AppRegistry {
  const persistPath = opts?.persistPath ?? DEFAULT_PERSIST_PATH()
  const shouldPersist = opts?.persist ?? opts?.persistPath !== undefined
  const loaded = shouldPersist ? loadState(persistPath) : undefined
  const state: AppRegistryState = loaded?.state ?? { apps: [], runs: [], applied: [] }
  // Only a persisting registry owns an on-disk state root; a test registry
  // leaves `stateDir` unset so its ledgers stay under the app's dataDir.
  const stateRoot = opts?.stateRoot ?? (shouldPersist ? join(dirname(persistPath), APP_STATE_ROOT_SUBDIR) : undefined)
  const issues: AppRegistryIssue[] = []
  const repairs = new Map<string, AppRegistryRepair>()
  const loadedApps: InstalledApp[] = []
  // A record written under the id of a built-in panel that is served on its own origin (an app installed before the panel existed) is never
  // loaded: the panel is the one thing served under that id, an old name of the id included. The record stays in the file as it is, untouched.
  const reservedIds = new Set(OWN_ORIGIN_PANEL_APPS.map(canonicalAppId))
  const heldBack: unknown[] = []
  const unavailableAppIds = new Set<string>()
  for (const rawApp of state.apps as unknown[]) {
    const rawId = typeof rawApp === "object" && rawApp !== null ? (rawApp as Record<string, unknown>)["appId"] : undefined
    if (typeof rawId === "string" && reservedIds.has(canonicalAppId(rawId))) {
      heldBack.push(rawApp)
      unavailableAppIds.add(rawId)
      console.warn(`[apps] the installed app "${rawId}" uses the id of a built-in panel; the panel is served under that id and the installed app is not loaded (its record and files are left as they are)`)
      continue
    }
    const { app, problems } = normalizeInstalledApp(rawApp)
    if (app === null) {
      if (typeof rawId === "string") unavailableAppIds.add(rawId)
      const rec = typeof rawApp === "object" && rawApp !== null ? (rawApp as Record<string, unknown>) : {}
      issues.push({
        kind: "dropped",
        appId: typeof rec["appId"] === "string" ? rec["appId"] : null,
        dir: typeof rec["dir"] === "string" ? rec["dir"] : null,
        problems,
      })
      continue
    }
    if (problems.length > 0) issues.push({ kind: "incomplete", appId: app.appId, dir: app.dir, problems })
    loadedApps.push(app)
  }
  state.apps = loadedApps
  // Backfill records installed before `stateDir` existed (persisted on the
  // next write) — the ledger moves on its first append (app-state.ts).
  if (stateRoot !== undefined) {
    state.apps = state.apps.map(a =>
      a.stateDir !== undefined ? a : { ...a, stateDir: defaultAppStateDir(stateRoot, a.appId) },
    )
  }

  const persist = (): void => {
    if (shouldPersist) saveState(heldBack.length > 0 ? { ...state, apps: [...state.apps, ...(heldBack as InstalledApp[])] } : state, persistPath)
  }

  // The `data-location-unsafe` set the config-load audit owns, kept apart
  // from the load-time `issues` so the audit can replace it wholesale on
  // each re-run without touching dropped/incomplete records. The
  // `data-unavailable`/`data-missing` set the availability audit owns is
  // kept apart for the same reason (and from the location set, so one
  // re-run never clobbers the other's findings).
  const dataLocationIssues: AppRegistryIssue[] = []
  const dataAvailabilityIssues: AppRegistryIssue[] = []

  return {
    ...(opts?.hostRelease !== undefined ? { hostRelease: opts.hostRelease } : {}),
    listIssues() {
      const dirMissing: AppRegistryIssue[] = state.apps
        .filter(a => !existsSync(a.dir))
        .map(a => ({ kind: "dir-missing", appId: a.appId, dir: a.dir, problems: [`dir no longer exists: ${a.dir}`] }))
      return [
        ...issues.map(i => ({ ...i })),
        ...dataLocationIssues.map(i => ({ ...i })),
        ...dataAvailabilityIssues.map(i => ({ ...i })),
        ...dirMissing,
      ]
    },
    setDataLocationIssues(reported) {
      dataLocationIssues.splice(0)
      dataLocationIssues.push(...reported.map(i => ({ ...i, kind: "data-location-unsafe" as const })))
    },
    setDataAvailabilityIssues(reported) {
      dataAvailabilityIssues.splice(0)
      dataAvailabilityIssues.push(
        ...reported.map(i => ({ ...i, kind: i.kind as "data-unavailable" | "data-missing" })),
      )
    },
    addDataAvailabilityIssue(issue) {
      for (let i = dataAvailabilityIssues.length - 1; i >= 0; i--) {
        if (dataAvailabilityIssues[i]!.appId === issue.appId) dataAvailabilityIssues.splice(i, 1)
      }
      dataAvailabilityIssues.push({ ...issue, kind: issue.kind })
    },
    markAppDataInitialized(appId, ids) {
      const idx = state.apps.findIndex(a => a.appId === appId)
      if (idx === -1) return undefined
      const prev = state.apps[idx]!
      const record: InstalledApp = {
        ...prev,
        ...(ids.dataRootId !== undefined ? { dataRootId: ids.dataRootId } : {}),
        ...(ids.stateRootId !== undefined ? { stateRootId: ids.stateRootId } : {}),
        updatedAt: new Date().toISOString(),
      }
      state.apps[idx] = record
      persist()
      return record
    },
    applyDataRelocation(appId, next) {
      const idx = state.apps.findIndex(a => a.appId === appId)
      if (idx === -1) return undefined
      const prev = state.apps[idx]!
      const stateMoved = next.stateDir !== undefined && resolve(next.stateDir) !== resolve(prev.stateDir ?? next.stateDir)
      const base: Record<string, unknown> = { ...prev }
      delete base["dataRootId"]
      // A state root id only becomes stale when the state plane actually
      // moved; a data-only relocation must not forget it.
      if (stateMoved) delete base["stateRootId"]
      delete base["previousDataDir"]
      delete base["previousStateDir"]
      const record: InstalledApp = {
        ...(base as unknown as InstalledApp),
        dataDir: next.dataDir,
        previousDataDir: next.previousDataDir,
        ...(next.dataRootId !== undefined ? { dataRootId: next.dataRootId } : {}),
        ...(next.stateDir !== undefined ? { stateDir: next.stateDir } : {}),
        ...(next.previousStateDir !== undefined ? { previousStateDir: next.previousStateDir } : {}),
        ...(next.stateRootId !== undefined ? { stateRootId: next.stateRootId } : {}),
        updatedAt: new Date().toISOString(),
      }
      state.apps[idx] = record
      persist()
      return record
    },
    revertDataRelocation(appId, ids) {
      const idx = state.apps.findIndex(a => a.appId === appId)
      if (idx === -1) return undefined
      const prev = state.apps[idx]!
      if (prev.previousDataDir === undefined) return undefined
      const base: Record<string, unknown> = { ...prev }
      delete base["dataRootId"]
      delete base["stateRootId"]
      delete base["previousDataDir"]
      delete base["previousStateDir"]
      const record: InstalledApp = {
        ...(base as unknown as InstalledApp),
        dataDir: prev.previousDataDir,
        ...(prev.previousStateDir !== undefined ? { stateDir: prev.previousStateDir } : {}),
        ...(ids.dataRootId !== undefined && ids.dataRootId !== null ? { dataRootId: ids.dataRootId } : {}),
        ...(ids.stateRootId !== undefined && ids.stateRootId !== null ? { stateRootId: ids.stateRootId } : {}),
        updatedAt: new Date().toISOString(),
      }
      state.apps[idx] = record
      persist()
      return record
    },
    persistPath() {
      return shouldPersist ? persistPath : undefined
    },
    upsertApp(input) {
      const now = new Date().toISOString()
      const idx = state.apps.findIndex(a => a.appId === input.appId)
      const stateDir =
        input.stateDir ??
        (idx === -1 ? undefined : state.apps[idx]!.stateDir) ??
        (stateRoot !== undefined ? defaultAppStateDir(stateRoot, input.appId) : undefined)
      // A reinstall never loses the marker-scheme init state: the record is
      // fully replaced below, so the root identities are carried over from
      // the previous record exactly like `stateDir` (a bare reinstall keeps
      // the app's data where it was, initialized under the same root) - but
      // ONLY while the plane did not move. A dataDir (stateDir) that differs
      // from the previous record's is a relocation, and the app was never
      // initialized under the NEW dir's root: carrying the old root id
      // forward would strand the app (every later guard call would compare
      // the new root's marker against the stale id and refuse
      // APP_DATA_UNAVAILABLE, with no code path to clear it). Dropping the
      // id makes the relocation a first initialization of the new dir: the
      // install's own init adopts a dir whose marker names this app under
      // the new root (data moved with its marker), initializes an empty
      // one, and refuses a foreign dir - the spec's relocation semantics.
      const dataRootId =
        input.dataRootId ??
        (idx !== -1 && state.apps[idx]!.dataDir === input.dataDir ? state.apps[idx]!.dataRootId : undefined)
      const stateRootId =
        input.stateRootId ?? (idx !== -1 && state.apps[idx]!.stateDir === stateDir ? state.apps[idx]!.stateRootId : undefined)
      const record: InstalledApp = {
        ...input,
        ...(stateDir !== undefined ? { stateDir } : {}),
        ...(dataRootId !== undefined ? { dataRootId } : {}),
        ...(stateRootId !== undefined ? { stateRootId } : {}),
        installedAt: idx === -1 ? now : state.apps[idx]!.installedAt,
        updatedAt: now,
      }
      if (idx === -1) state.apps.push(record)
      else state.apps[idx] = record
      unavailableAppIds.delete(record.appId)
      for (let i = issues.length - 1; i >= 0; i--) {
        if (issues[i]!.appId === input.appId) issues.splice(i, 1)
      }
      for (let i = dataLocationIssues.length - 1; i >= 0; i--) {
        if (dataLocationIssues[i]!.appId === input.appId) dataLocationIssues.splice(i, 1)
      }
      for (let i = dataAvailabilityIssues.length - 1; i >= 0; i--) {
        if (dataAvailabilityIssues[i]!.appId === input.appId) dataAvailabilityIssues.splice(i, 1)
      }
      persist()
      return record
    },
    recordRepoint(appId, from, to) {
      repairs.set(appId, { kind: "dir-repointed", appId, from, to, at: new Date().toISOString() })
    },
    listRepairs() {
      return [...repairs.values()]
    },
    getApp(appId) {
      return state.apps.find(a => a.appId === appId)
    },
    listApps() {
      return [...state.apps]
    },
    loadStatus: loaded?.status ?? "missing",
    hasAppRecord(appId) {
      return unavailableAppIds.has(appId) || state.apps.some(app => app.appId === appId)
    },
    removeApp(appId) {
      const idx = state.apps.findIndex(a => a.appId === appId)
      if (idx === -1) return undefined
      const [removed] = state.apps.splice(idx, 1)
      for (let i = issues.length - 1; i >= 0; i--) {
        if (issues[i]!.appId === appId) issues.splice(i, 1)
      }
      for (let i = dataLocationIssues.length - 1; i >= 0; i--) {
        if (dataLocationIssues[i]!.appId === appId) dataLocationIssues.splice(i, 1)
      }
      for (let i = dataAvailabilityIssues.length - 1; i >= 0; i--) {
        if (dataAvailabilityIssues[i]!.appId === appId) dataAvailabilityIssues.splice(i, 1)
      }
      persist()
      return removed
    },
    createRun(input) {
      const run: AppRun = {
        appRunId: `apprun_${randomUUID()}`,
        appId: input.appId,
        sessions: [...input.sessions],
        ...(input.sequence !== undefined ? { sequence: [...input.sequence] } : {}),
        startedAt: new Date().toISOString(),
        status: "running",
        ...(input.adapter !== undefined ? { adapter: input.adapter } : {}),
        ...(input.harness !== undefined ? { harness: input.harness } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
      }
      state.runs.push(run)
      persist()
      return run
    },
    addRunSession(appRunId, session) {
      const run = state.runs.find(r => r.appRunId === appRunId)
      if (!run) return undefined
      run.sessions.push(session)
      persist()
      return run
    },
    getRun(appRunId) {
      return state.runs.find(r => r.appRunId === appRunId)
    },
    listRuns() {
      return [...state.runs]
    },
    endRun(appRunId, opts) {
      const run = state.runs.find(r => r.appRunId === appRunId)
      if (!run) return undefined
      run.status = opts?.status ?? "cancelled"
      run.endedAt = new Date().toISOString()
      if (opts?.error !== undefined) run.error = opts.error
      if (opts?.errorCode !== undefined) run.errorCode = opts.errorCode
      persist()
      return run
    },
    applyApp(input) {
      const idx = state.applied.findIndex(
        m => m.scopeId === input.scopeId && m.appId === input.appId
      )
      const mount: AppliedMount = {
        scopeId: input.scopeId,
        appId: input.appId,
        appliedAt: idx === -1 ? new Date().toISOString() : state.applied[idx]!.appliedAt,
      }
      if (idx === -1) state.applied.push(mount)
      else state.applied[idx] = mount
      persist()
      return mount
    },
    unapplyApp(input) {
      const idx = state.applied.findIndex(
        m => m.scopeId === input.scopeId && m.appId === input.appId
      )
      if (idx === -1) return undefined
      const removed = state.applied[idx]!
      state.applied.splice(idx, 1)
      persist()
      return removed
    },
    listApplied(scopeId) {
      if (scopeId === undefined) return [...state.applied]
      return state.applied.filter(m => m.scopeId === scopeId)
    },
  }
}
