import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `app-tools.ts` (install, resync, updates, list, run, status, stop,
 * apply, unapply, call, uninstall, catalog, link_mint, tool_call, artifact and
 * skill reads), `app-data.ts` (data and state tools), `app-state.ts` (event
 * kinds), `app-external.ts`, `tunnels/app-tools.ts`, `app-pull-tools.ts`,
 * `app-ui-apps.ts` (per-app panel tools), `commands/app.ts` (CLI).
 *
 * The per-app panel tools (`app_ui_<slug>`) are NOT documented as a family:
 * they are generated at request time for each installed app that ships a `ui`
 * block (`appUiToolId`), so their names are not part of the fixed daemon tool
 * list and their number depends on what is installed.
 */

const APP_ID = "@example/code-team"

export const appToolDoc = defineToolFamilyDoc({
  family: "app",
  title: "Apps: install, apply and run",
  summary:
    "Install an AIP-53 app (a bundle of agents and workflows), keep it current, apply it to a scope, run its agents as sessions, and remove it.",
  whenToUse: [
    "Install an app from a local directory, a git repo or a packed `.agentapp` bundle, or browse and update what a catalog offers.",
    "Run an installed app's agents together or one after another and follow or stop the run.",
    "Let one installed app call a workflow another app exposes.",
    "Read which modules fill an app's slots, or call a role of a module bound to your own app (AIP-53 module slots).",
  ],
  workflow: [
    "Install with `app_install` (or pick an entry from `app_catalog` and pass its `source`); the result carries the `appId`.",
    "Make it available in a scope with `app_apply {appId}`; check what is mounted with `app_list_applied`.",
    "Start the agents with `app_run {appId}`; the result carries `appRunId`, then poll `app_status {appRunId}` or end it with `app_stop`.",
    "To remove it: `app_stop` any run, `app_unapply` from every scope, then `app_uninstall`.",
  ],
  cliCommands: [
    {
      verb: "app",
      command: "agentproto app install /path/to/app",
      note: "Installs through the running daemon (`app_install`). `app resync <appId>` is `app_resync`; `app list` lists installed apps.",
    },
    {
      verb: "app",
      command: "agentproto app pack /path/to/app --out code-team.agentapp",
      note: "Builds a `.agentapp` bundle that `app_install {file}` accepts. Also `app unpack`, `app init`, `app validate`, `app build`, `app dev` and `app serve`; no MCP tool.",
    },
    {
      verb: "app",
      command: "agentproto app setup @example/code-team --yes --answer cloud-computer=none",
      note: "Runs the app's `setup[]` steps (`app_setup_run`); `--dry-run` is `app_setup_status`'s evaluation. Exit 0 once the app is ready.",
    },
  ],
  seeAlso: ["ap-apps", "app-data", "app-ui", "ap-import-mcp", "approvals"],
  tools: {
    app_install: {
      effect: "write",
      examples: [
        {
          label: "Install from an emitted app directory",
          args: { dir: "/path/to/app" },
          outcome: "Returns the installed record (`appId`, `version`, `dir`, `dataDir`, `agents`, `workflows`, ...), plus `unmetRequires` when a required app is missing (an `optional: true` dependency that is absent is not reported).",
        },
        {
          label: "Install a pinned git commit",
          args: { url: "https://example.com/team/code-team.git", ref: "main", sha: "0123456789abcdef0123456789abcdef01234567" },
          outcome: "Clones the repo; the install is refused when the cloned commit is not `sha`. The commit is recorded in `source.sha` for `app_resync`.",
        },
        {
          label: "Install a packed bundle with its digest",
          args: { url: "https://example.com/code-team.agentapp", sha256: "0000000000000000000000000000000000000000000000000000000000000000" },
          outcome: "Downloads the bundle and verifies its digest before installing anything. With `catalogUrl` and `sha256`, when that configured catalog has a bundle entry with this same `url` and digest, a bundle that is not the app and version of that entry is refused too, and a file that does not match the entry's `archiveSha256` is refused before it is opened. Without `sha256`, without such an entry, or with `file`, there is no such check.",
        },
        {
          label: "Install a paid app with its license file",
          args: { url: "https://apps.example.com/reports-2.0.0.agentapp", sha256: "0000000000000000000000000000000000000000000000000000000000000000", catalogUrl: "https://apps.example.com/catalog.json", licenseFile: "/path/to/license.txt" },
          outcome: "Records the entitlement of the file, checks it, then downloads the package with it. Without `licenseFile`, the entitlement already recorded for the app is used. The record notes `license: {licenseId, editions?, purchaseUrl?}`. When the app is not installed and its listed version came out after the update window of the entitlement, the latest version it covers is installed, and `insteadOf: {version, reason}` names the listed one, with `renewal: {url, licenseId}`.",
        },
      ],
      returns: "`appId` for every other app tool, `dataDir`, and `unmetRequires` (reason `not-installed`, `version-mismatch` or `tool-not-exposed`; `optional: true` on an entry marked optional whose provider is installed but outside its version range or missing a tool: it grants nothing and blocks nothing). An app whose `requires.agentproto` is newer than this daemon is refused, here and at `app_resync` and `app_run`, and its sessions are not resumed, restarted or continued; nothing installed is changed or removed. Reinstalling stops services removed from APP.md and reports them in `services.removed`. With the host link policy enabled, `linkRouteAdded: \"telegram-allowed\"` reports a manifest that newly declares the Telegram route.",
      pitfalls: [
        "Give exactly one source (`dir`, `url` or `file`); any other combination is refused. `ref`, `subdir` and `sha` only apply to a git `url`; `sha256` only to a `.agentapp`. A `.agentapp` never runs a UI build, and a git app builds only with `allowBuild: true`.",
        "`licenseFile` is the absolute path of a file, never the entitlement itself: tool arguments are kept in transcripts. A publisher that is new on this machine, or whose keys changed, is never confirmed by a tool call: the refusal gives the `agentproto app license add` command the user runs in their own terminal. A paid app is refused before anything is downloaded or changed, with `errorCode` `entitlement-required`, `entitlement-invalid` (another edition of the app included), `entitlement-unsupported` (update agentproto) or `entitlement-version-not-covered`. A 401 or 403 from the publisher is asked once and keeps the recorded entitlement. `app_uninstall` keeps it too.",
        "A `dir` inside a linked git worktree is refused for an app already installed from a live directory unless `repoint: true`, because the worktree disappears with its branch.",
        "Whatever level of the data plan produced it, a `dataDir` inside a forbidden location is refused with the violated rule named: a folder of an agentproto home that no tool writes (`docs/reference/protected-files.md`), inside the app's code dir (a reinstall replaces that tree), inside a git working tree, or inside a temporary directory. An install recorded in a forbidden location before the control is not broken: it keeps running, flagged `data-location-unsafe` in `registryProblems` until it is relocated; that flag does not cover the folders of an agentproto home yet. Data markers: a first install into a MARKED root records the root's id on the app and writes `.agentproto-app-data.json` into its data dir; a reinstall onto the same data dir keeps both. A reinstall onto a DIFFERENT data dir is a relocation: the stale root id is dropped and the new dir is first-initialized (a dir whose marker names this app under the new root is adopted, an empty one created, a foreign or non-empty markerless one refused with `APP_DATA_CONFLICT` and nothing installed). A data dir whose marker names a different root (or that holds files with no marker) is refused with `APP_DATA_CONFLICT`; an UNMARKED root only downgrades the install to an immediate `data-unavailable` registry issue naming `agentproto app data init-root` (the app runs, its data tools refuse with `APP_DATA_UNAVAILABLE` until the root is marked).",
        "Every tool id used by a WORKFLOW.md step must be dispatchable by the daemon; missing ones are all reported at once and nothing is installed. A `ui.tools` entry that resolves to no tool (not a daemon tool, not one of the app's own tools, not a tool of a connected import) does not block the install: it comes back in `warnings` and in the daemon log, with a \"did you mean imported:<alias>/<tool>?\" when an import has a tool of that name. An entry that cannot be checked yet (an import not connected at install time) reads \"could not verify\" instead of unknown. Not available to a session of an app.",
      ],
      aip: [53],
    },
    app_install_plan: {
      effect: "read",
      examples: [
        { label: "See what installing an app would install", args: { appId: APP_ID }, outcome: "Returns `{ root, steps, alreadyInstalled, optional, problems, installable }`: `steps` in install order (dependencies first, the app last), each with its version, pinned `source` and the catalog it comes from. Nothing is installed." },
        { label: "Look in one catalog first", args: { appId: APP_ID, catalogUrl: "https://catalog.example/app-catalog.json" }, outcome: "A dependency missing from that catalog is looked up in the other catalogs, then in the local catalog file." },
      ],
      returns: "`problems[]` with a `code` (`not-found`, `unreadable`, `refused`, `cycle`, `installed-version-mismatch`, `version-conflict`, `version-unknown`, `too-large`) and a `message`; `warnings` for a catalog source that could not be read; on a step read from a local directory, `ownerOpens` (the writes its `ui.remote.open` opens to the owner from a messaging client: a TOOL.md can be wrong, so the plan shows them; a catalog step is not read before it is staged); `planToken` (single use, 5 minutes) when the plan is installable, for `app_install_plan_apply`.",
      pitfalls: [
        "An installed dependency is never updated or descended into; one outside the requested range is a problem, fixed with `app_resync`.",
        "With the host link policy enabled, a local step reports `linkRouteAdded: \"telegram-allowed\"` when its manifest adds the Telegram route. For catalog steps, the apply result can report it after the manifest is read.",
        "Optional dependencies are listed under `optional`, never installed by the plan.",
        "A plan has at most 32 apps. An app given by free URL has no catalog entry, so its dependencies are not known: install it with `app_install`.",
      ],
    },
    app_provision: {
      effect: "write",
      examples: [
        { label: "Provision an app folder the host ships", args: { dir: "/path/to/app" }, outcome: "`installed` when the app was not there, `updated` when the same folder changed, `unchanged` when nothing did." },
        { label: "Provision from a catalog", args: { appId: APP_ID, catalogUrl: "https://catalog.example/app-catalog.json" }, outcome: "`updated` when the catalog it was installed from lists a newer release, `unchanged` otherwise." },
        { label: "An app the user installed from their own folder", args: { dir: "/path/to/other/copy" }, outcome: "`kept`, reason `installed-by-hand`: nothing is written, and `installedVersion` and `offeredVersion` say what each side has." },
      ],
      returns: "`{appId, action, reason?, message?, installedVersion?, installedDir?, offeredVersion?, refusal?, replacedRecordPath?, warnings?, importBinding?}`; `installedDir` is the folder the installed app runs from (absent when nothing is installed). `action` is `installed`, `updated`, `unchanged`, `kept` or `refused`; `reason` is `installed-by-hand`, `other-source`, `data-location`, `folder-unavailable`, `catalog-stale` or `refused`. A check that refuses gives `refusal: {code, reason}` as it was given: `kept` when the app is already installed, `refused` otherwise. With the host link policy enabled, `linkRouteAdded` reports a newly declared Telegram route.",
      pitfalls: [
        "Not for an install the user asked for: use `app_install`, which re-points an app as before. To move to the offered version of a `kept` app, install it with `app_install`; its data follows.",
        "Never moves, copies or deletes data. A refused data location comes back `kept` (or `refused` for a new app) with the `app_data_relocate` step to take.",
        "When the recorded folder is really absent, the app is installed over its record and the previous record is saved under `<daemon dir>/apps/.replaced/` first. A folder that cannot be read for another reason, or that sits under a mount point that is missing (an unplugged disk), is `kept` with `folder-unavailable` and nothing is written. A catalog package is never swapped into an existing folder that no installed app occupies unless its `APP.md` names the same app and no data of the app lies inside it: any other is an error that names the folder, left untouched.",
        "It never retries by itself: a caller that gets `refused` should retry only when the offered version or the right has changed.",
        "A catalog that could only be read from an old copy (it was unreachable) is never installed from: an installed app is `kept` with `catalog-stale`, a missing one is an error. A catalog package is checked before anything is written: it must declare the id asked for and must not land in the folder of another installed app. A paid app is refused with an `entitlement-*` code when no recorded entitlement covers the offered version; an app that is not installed then gets the latest version its entitlement covers, if the publisher keeps it, and `offeredVersion` names it. With `catalogUrl`, only that catalog is read. A build runs only when updating a git app that was installed with its build agreed, as `app_resync` does; a new install never builds.",
      ],
      aip: [53],
    },
    app_install_plan_apply: {
      effect: "write",
      examples: [
        { label: "Install a plan", args: { planToken: "<planToken of app_install_plan>" }, outcome: "Installs the plan's apps in order, dependencies first, and returns `{ installed, skipped }`." },
      ],
      returns: "`installed[]` (appId, version, dir, dataDir) and `skipped[]` (installed since the plan was computed, at the planned version). An error names the failing step and carries `rolledBack`; `rollbackIncomplete` (app and reason) when a removal itself failed, which lists that app and the apps left installed because of it; and `dataKept`, `stateKept` for folders left in place (a data folder is removed only when it was known not to exist before its step). `setAside` (on success or failure) lists folders of an earlier installation that were set aside and are still there, with their paths.",
      pitfalls: [
        "The token is single use and lasts 5 minutes; an unknown, used or expired token needs a new `app_install_plan`. An app installed in the meantime at another version makes the plan out of date (`plan-stale`) and nothing is installed.",
        "A downloaded package whose folder under the apps folder already exists (`app_uninstall` leaves it) is set aside under a `.old-` name if its `APP.md` names the same app and no data lies inside it, and deleted only once the whole plan succeeded; if a step fails, it is put back. Another app's folder, an unreadable one, or one holding the data is refused untouched, with its path. A step whose `APP.md` needs a plan app outside the range it asks for fails.",
        "If a step fails, the apps this call installed are removed again in reverse order, never an app installed before the call; a local directory step loses its record, never its folder. If one removal fails, the rollback stops there and the apps installed before it stay, since it may need them.",
        "Only the requested app may build, and only from git with `allowBuild: true`. Setup, secrets and service exposure are separate steps with their own agreement. Not available to a session of an app.",
        "The lock only serializes `app_install_plan_apply` calls: a concurrent `app_install`, `app_resync`, `app_uninstall` or `app_data_*` is not held off while a plan is applied or rolled back.",
      ],
    },
    app_resync: {
      effect: "write",
      examples: [
        { label: "Re-check a remote install", args: { appId: APP_ID }, outcome: "`{changed:false}` when the source has not moved, `{changed:true, from, to}` after a reinstall (the data dir is kept)." },
        { label: "Re-read a local install", args: { appId: APP_ID }, outcome: "Re-installs the app from its own `dir` (data dir kept): `{appId, changed, dir, version}`, `changed` saying whether the record moved." },
      ],
      returns: "`changed`, and `from`/`to` pins after a remote reinstall (`dir` and `version` for a local one), plus `services` when present (e.g. `services.removed` after services are dropped), `warnings` from that install (e.g. a `ui.tools` entry that resolves to no tool) and `importBinding` when its imports bound with warnings.",
      pitfalls: ["Reinstalling during a resync stops services removed from APP.md and reports them in `services.removed`.", "The answer carries `ownerOpens` when the app lists `ui.remote.open`, and `ownerOpensAdded` when this update added a tool to it (a re-sync from a local dir also logs it). With the host link policy enabled, the answer carries `linkRouteAdded` when the update adds the Telegram route.", "An app installed from a local `dir` has no source to follow: it is re-installed from that same dir, so its record follows an APP.md changed in place. The daemon also does this at startup, except for an APP.md that declares `ui.build` (the daemon runs no build command on its own: call `app_resync`). An APP.md that now declares another id is refused: use `app_install`.", "A version marked as a repair (`fix`) is installed even after the update window. When the entitlement of a paid app does not cover the new version, or the publisher refuses it such a repair, the latest one it covers is installed if it is strictly newer than the installed one; `insteadOf: {version, reason}` then names the listed one, with `renewal: {url, licenseId}`. Otherwise the update is refused with `errorCode: entitlement-version-not-covered` and `renewal`; one whose catalog cannot be read is refused too. The installed version and its data stay, and keep working.", "Not available to a session of an app."],
    },
    app_updates: {
      effect: "read",
      examples: [
        { label: "Check every catalog-tracked app", args: {}, outcome: "Returns `{ updates: [{appId, from, to, catalogUrl}], upToDate, notListed, untracked }`; nothing is installed." },
        { label: "Check one app and bypass the cache", args: { appId: APP_ID, refresh: true }, outcome: "Same shape for that app, refetching the catalog instead of using the 5-minute cache." },
      ],
      returns: "`updates[].appId` to pass to `app_resync`; for a paid app, `covered`, and when it is false `code`, `reason` and `renewal: {url, licenseId}`, plus `coveredVersion` when the entitlement covers a version newer than the installed one (`app_resync` installs that one; without it, `app_resync` refuses); `untracked` lists remote installs not tied to a catalog.",
    },
    app_catalog: {
      effect: "read",
      examples: [
        { label: "Browse the catalogs", args: {}, outcome: "Returns entries merged with install status (`installed`, `installedVersion`, `hasUi`, `hasArtifact`, `hasSkill`) and catalog relations (`updateAvailable`, `replaces`); remote entries carry a `source` to pass to `app_install`." },
        { label: "Refetch remote sources", args: { refresh: true }, outcome: "Bypasses the 5-minute remote cache." },
      ],
      returns: "Entries with `appId`, `source`, `catalogUrl` (pass it as `app_install.catalogUrl` so updates follow that catalog), `installed`, `installedVersion` for an installed catalog entry, `updateAvailable` when the catalog offers a newer version, and `replaces` when the entry supersedes an older app id, and `dependencies` (`id`, `version?`, `optional?`) when its app requires other apps. Experimental, paid catalogs: a paid entry also carries `entitlement` (`required`, `purchaseUrl`, and when the publisher gives them `editions`, `fix`, `model`, `trialUrl`), `releasedAt` and, in its `source`, `archiveSha256`; a row with `installable: false` and no `source` is a showcase (a listing with no package: `publisherCatalogUrl` says where the publisher lists the installable entry), always after the installable rows, and must never be offered for install; a `{ sources }` block (after the rows, before any `{ warnings }`), present only when a source announces any, gives each source's `keys`, `latestCoveredUrl` and `entitlementRefreshUrl` next to that source's `catalogUrl` (keys are valid for that catalog only). Builtin panels carry `builtin: true` and category `builtin`.",
      pitfalls: [
        "A failing catalog source shows up as a trailing `{ warnings }` block, not as an error, so an empty list can mean an unreachable source.",
        "Builtin fallback panels are hidden once their native app is installed: `@agentproto/store` after `@agentproto/app-store`, and `@agentproto/session-chat-widget` after `@agentproto/session-chat`.",
      ],
    },
    app_list: {
      effect: "read",
      examples: [
        { label: "List installed apps", args: {}, outcome: "Compact entries (`appId`, `name`, `version`, `dir`, `dataDir`, agent and workflow ids, latest 20 runs) with `runCount`." },
        { label: "Full records", args: { full: true, limit: 10 }, outcome: "Complete installed records including `ui`, artifact and skill details." },
      ],
      returns: "`appId` and `runs[].appRunId` for `app_status`; `dirMissing: true` flags an install whose directory is gone; `unmetRequires` shows dependencies that do not hold; `configPending: true` (with `configFile`) flags an app whose declared `data.config` is still missing or untouched from its shipped example (it never blocks the app); `setup: {state, pending}` appears for an app that declares `setup[]` steps (`ready` or `required`, with the ids of the unsatisfied required steps; `checks` counts the check steps not evaluated here, see `app_setup_status`); `registryProblems` carries registry issues: an install whose data dir sits in a forbidden location (under its code dir, in a git working tree, in a temp dir) shows a `data-location-unsafe` alert there, an app whose data root lost its marker (or whose initialized data dir or its marker is gone) shows `data-unavailable` / `data-missing`.",
      pitfalls: [
        "Only the latest 20 runs are listed per app; read an older run directly with `app_status {appRunId}`.",
        "An app whose `ui.hidden` is true is still listed here (with its tools, routines and data); it is only left out of the panel launcher.",
      ],
    },
    app_setup_status: {
      effect: "read",
      examples: [
        { label: "Where does setup stand", args: { appId: APP_ID }, outcome: "Per step `status` (`done`, `skipped`, `declined`, `not-applicable`, `pending`, `failed`), what a pending step `needs`, and `state: ready | required`. A secret step comes back `pending` with `needs: {type: \"protected\", url}`." },
      ],
      returns: "`{appId, state, steps[], pending[], errors[], answers}`. `answers` holds only non-secret values. A `check` step is evaluated live and is never recorded as done; a command check is not run here.",
      pitfalls: [
        "Nothing is recorded: it is the same evaluation as `app_setup_run {dryRun: true}` without answers.",
        "An app that declares no `setup[]` answers `state: ready` with no steps.",
      ],
    },
    app_setup_run: {
      effect: "write",
      examples: [
        { label: "Finish setup headless", args: { appId: APP_ID, yes: true }, outcome: "Applies every default, then stops at the steps that need a human; they come back `pending` with their `needs`." },
        { label: "Answer a choice", args: { appId: APP_ID, answers: { "cloud-computer": "none" } }, outcome: "Records the answer, then continues with the later steps." },
        { label: "Re-run one step", args: { appId: APP_ID, only: ["cloud-computer"], force: true }, outcome: "Re-asks that step; steps whose `when` depends on it are marked pending." },
      ],
      returns: "Same shape as `app_setup_status`, after the pass. `errors[].code` is `setup_failed` (a step errored or a required `check` failed; the pass stops there), `setup_unsupported_step` (a `pairing`, `oauth`, `cmd` or vendor `x-*` step, or a secret `prompt` whose `persist.secret_slug` this host cannot store; the other steps still run) or `setup_consent_required` (a command needs `allowSetupCmd`).",
      pitfalls: [
        "A step that is already `done` under the same definition is not replayed; `force` ignores the ledger, `skip_if` and the probes, never `when`.",
        "`yes` applies defaults only; it never grants `allowSetupCmd`, and an `external` step stays pending until `answers[<id>]` is `true`.",
        "An unknown step id in `only`, `decline` or `answers`, or an unknown field, is refused.",
        "A secret `prompt` (`type: secret`) is never answered through this tool: it comes back `pending` with `needs: {type: \"protected\", url}`, the path of a page the daemon serves (`GET /apps/<appId>/setup/steps/<stepId>`). The person types the value there; it goes straight to `persist.secret_slug` and never through a tool call, an answer, the ledger or a log. Passing it in `answers` refuses the whole call as bad input, before any step runs. The page is meant for the daemon's own origin: under bearer auth on a non-loopback request its form submit is refused. Afterwards the step is `done` with `persistedTo: secret:<slug>` and no value. This host stores only a Telegram bot token slot (`[<owner>/]telegram-bot-token`, alias = the slug with `/` replaced by `-`); `telegram_bot_token_status` with that alias answers `configured: true`.",
        "`agentproto app setup <appId> [--only <id>] [--force] [--dry-run] [--yes] [--answer <id>=<value>] [--decline <id>] [--allow-setup-cmd]` runs the same engine.",
      ],
    },
    app_apply: {
      effect: "write",
      examples: [
        { label: "Apply to the root scope", args: { appId: APP_ID }, outcome: "Returns `{scopeId, appId, appliedAt, agents, workflows}`; re-applying only refreshes the timestamp." },
        { label: "Install and apply in one call", args: { appId: APP_ID, scopeId: "team-primary", dir: "/path/to/app" }, outcome: "Installs from `dir` first when the app is not installed, then applies it to `team-primary`." },
      ],
      returns: "`agents` and `workflows` now active in the scope. With the host link policy enabled, an install from `dir` that declares the Telegram route also reports `linkRouteAdded`.",
      pitfalls: ["Every app named in the app's `requires` must already be applied to the same scope, with a satisfying version, or the call fails.", "Not available to a session of an app."],
    },
    app_unapply: {
      effect: "write",
      examples: [{ label: "Remove from a scope", args: { appId: APP_ID, scopeId: "team-primary" }, outcome: "Returns the removed mount. `scopeId` defaults to `root`." }],
      returns: "The removed `{scopeId, appId, appliedAt}`.",
      pitfalls: ["Refused while another app applied in the same scope requires this one; unapply that one first.", "Not available to a session of an app."],
    },
    app_list_applied: {
      effect: "read",
      examples: [
        { label: "Every mount", args: {}, outcome: "Compact entries `{scopeId, appId, appliedAt}` plus slim agent and workflow ids." },
        { label: "One scope", args: { scopeId: "team-primary" }, outcome: "Only the mounts of that scope." },
      ],
      returns: "`scopeId` and `appId` pairs to pass to `app_unapply`.",
    },
    app_run: {
      effect: "external",
      examples: [
        { label: "Run every agent at once", args: { appId: APP_ID, prompt: "Review the auth module" }, outcome: "Spawns one session per bundled agent under a new `appRunId`; returns `{appRunId, status, sessions}`." },
        { label: "Run agents one after another", args: { appId: APP_ID, sequence: ["scout", "tailor"], prompt: "Find roles" }, outcome: "Spawns `scout`, waits until it ends, then `tailor`, all under one `appRunId`; the call returns when the last agent ended." },
        { label: "Sequence in the background", args: { appId: APP_ID, sequence: ["scout", "tailor"], wait: false }, outcome: "Returns after the first spawn while the rest continues; poll `app_status`." },
      ],
      returns: "`appRunId` for `app_status` and `app_stop`, and `sessions[]` with each `sessionId`; failed agents appear under `errors`.",
      pitfalls: [
        "`agents` is ignored when `sequence` is set; `wait` only matters for a sequence.",
        "Sessions run in the app's installed `dir` unless `cwd` is given. `harness` and `model`, when given, override every agent's own choice. An agent whose AGENT.md says `model: auto` with no `metadata.harness`, run without `harness`, `model` or `access`, runs on the first harness that starts here: your default harness presets, then Claude Code or Codex when signed in (a login on this machine, or an auth profile bound to one: the profile wins), then an API key alone. Its entry in `sessions[]` carries `harness` and `harnessReason`; when none starts, `errors` says what to connect. App sessions do not run on Hermes for now: named, it is refused; as a default preset, it is skipped for the next harness. Every spawned session also runs with the app's resolved data dir in its environment as `AGENTPROTO_APP_DATA_DIR` - the same path the `app_data_*` tools resolve against, so an agent's own scripts never guess or hard-code `<appDir>/data` (AIP-53 data plan). Its AGENT.md `tools` entries `{ kind: mcp, server: agentproto, allow: [...] }` reach the session exactly as they do through `agent_start`: the `write`/`approve` tools this app exposes under those exact names are visible to it, and nothing else.",
        "A sequential run polls each session for a bounded time (about 2 minutes); past that the run moves on, and `app_status` reconciles the real state later. A sequence that waits (the default) detaches by default, even on a host with no `tools` config: a session the daemon can wake, on a mount that exposes `tool_job_get`, gets a job id after about 15 s and one report with the normal result. To keep the blocking call pass `detach: \"never\"`, set `tools.detach` for `app_run`, or call from a client that is not a wakeable session (an external client stays synchronous). `tool_job_cancel` then spawns no further agent and leaves the session already running alone (`app_stop` or `agent_kill` ends it); the run is recorded as `cancelled`, and a `cancelled` sequence can still have a live session. Only a cancel of the job does this: a client that gives up before the call detaches changes nothing. `agents` without `sequence`, and `wait: false`, answer at once and never detach. A waiting sequence records its `appRunId` only when it ends, so `app_status` cannot show it while the call runs: follow the spawned sessions with `session_list`; the `appRunId` comes with the report.",
        "`adapter` is a deprecated alias of `harness`; use `harness`.",
        "An app whose data root carries no marker (or a foreign one) is refused with `APP_DATA_UNAVAILABLE`; an initialized app whose data dir or its marker is gone is refused with `APP_DATA_MISSING`. Both name the expected marker and its path, and nothing is created on the way. A session of an app can only run that app, with a `cwd` it can read itself.",
      ],
      aip: [53],
    },
    app_status: {
      effect: "read",
      examples: [
        { label: "Poll a run", args: { appRunId: "run_example" }, outcome: "Slim `{agentId, sessionId, status, activity}` per session (with `harness` and `harnessReason` when the runtime chose the harness) plus the app's workflow runs." },
        { label: "Full descriptors", args: { appRunId: "run_example", full: true }, outcome: "Full session descriptors and workflow step outputs." },
      ],
      returns: "The run `activity` and `status`, and both per session; `sessionId` values feed the session tools. `activity` is `{state, reason?, message?}`: `busy` (a turn is running, queued or about to start), `waiting` (idle, but a question, a permission, a sub-agent, a workflow, a background task, a retry or another wake-up is pending; `reason` says which), `succeeded` (the last turn ended cleanly and nothing is pending), `error` (the last turn failed or was interrupted, or the session was stopped or is gone; `message` is a short masked text when there is one). `reason: interrupted` or `stopped` is someone's own stop, not a breakdown. `killed-mid-turn` is a session that ended in the middle of its work.",
      pitfalls: [
        "To know that a launch is over, read the run's `activity.state`: it is over at `succeeded` or `error`. Do not wait for `status` to leave `running`: it follows the session process, which stays open after the agent answered.",
        "`activity` is computed on each read and never stored: a new message to a finished session makes it `busy` again. A run started without a `prompt` stays `busy` (`not-started`) until its first turn ends. After a restart or a migration `activity` follows the new session, while `status` keeps describing the one the run started.",
        "An agent that scheduled its own next wake-up (a follow, a watch, a recurring prompt) reads `waiting`, not `succeeded`, for as long as that wake-up exists.",
      ],
    },
    app_stop: {
      effect: "write",
      examples: [{ label: "Cancel a run", args: { appRunId: "run_example" }, outcome: "Kills every session of the run and marks it `cancelled`; returns `{appRunId, killed, notFound?, status}`." }],
      returns: "`killed` session ids; `notFound` lists sessions that were already gone.",
      pitfalls: ["It also stops a background `sequence`: agents not yet spawned never start."],
    },
    app_uninstall: {
      effect: "write",
      examples: [{ label: "Remove an app", args: { appId: APP_ID }, outcome: "Removes the record and returns `{appId}`." }],
      returns: "`appId`, and `services` when background services of the app were stopped.",
      pitfalls: ["Refused while the app is applied to any scope or has a running `app_run`: `app_unapply` and `app_stop` first.", "Not available to a session of an app."],
    },
    app_modules: {
      effect: "read",
      examples: [
        { label: "Read a host's slots", args: { appId: "@example/studio" }, outcome: "Returns `{appId, slots: [{id, version, modules: [{appId, bound, descriptor?, reason?, detail?}]}]}`: what the host declares and which installed modules fill each slot." },
        { label: "Read a module's bindings", args: { appId: "@example/promo-videos" }, outcome: "One entry per binding the module declares, its `modules` holding the module itself, so `bound` says whether its own binding holds." },
      ],
      returns: "`slots[].modules[].bound`; when true, `descriptor`: the module's descriptor exactly as it was validated against the slot's schema (the file is not read a second time), so a host can show a module's name, formats or duration without reading its bundle. It is absent when `bound` is false, since nothing was validated; then `reason` (`not-installed`, `version-mismatch`, `slot-unknown`, `descriptor-missing`, `descriptor-invalid`, `role-missing`, `role-undeclared`, `role-kind-mismatch`, `role-access-wider`, `role-not-offered`) and a `detail` sentence naming what failed. `version` is the slot's version, present only when its host is installed and declares the slot.",
      pitfalls: [
        "It lists what the host can actually call: a module that is not installed does not appear, and its slot reads as empty, not broken.",
        "`descriptor` is the validated document, never a refused one: do not look for it on a `bound: false` entry (AIP-53 1.6.1, optional).",
        "It binds, installs and repairs nothing; the answer is recomputed on every call.",
      ],
      aip: [53],
    },
    app_module_call: {
      effect: "external",
      examples: [
        { label: "Call a tool role", args: { callerAppId: "@example/studio", appId: "@example/promo-videos", slot: "video-type", role: "projects", input: {} }, outcome: "Runs the one tool the module named for `projects`, as a normal call, and returns its result." },
        { label: "Start a workflow role", args: { callerAppId: "@example/studio", appId: "@example/promo-videos", slot: "video-type", role: "produce", input: { brief: "launch" }, wait: false }, outcome: "Returns `{ok: true, status: \"running\", runId, durationMs}`; read the run with `workflow_status`." },
      ],
      returns: "A tool role returns the tool's own result. A workflow role returns what `app_call` returns (`output` and `runId`, or `status: \"running\"` and `runId`). Refusals carry an `errorCode`: `caller-not-installed`, `module-not-installed`, `not-bound`, `binding-refused` (the message gives the `app_modules` reason), `role-undeclared`, `role-not-filled`, `host-too-old`, `data-unavailable`, plus the caller errors of `app_call`.",
      pitfalls: [
        "`appId` names the module and the host is the caller's own app, proved like `app_call` (call token or the workflow the call comes from). A module bound to another app is refused.",
        "It takes a role, never a tool or workflow id. Only the entry the module named for that role is reached, and it keeps its own access class, approvals and deny and allow lists: a `write` entry needs the same opt-in a direct call needs.",
        "A role call grants the host's agents nothing beyond that one call.",
      ],
      aip: [53],
    },
    app_call: {
      effect: "external",
      examples: [
        {
          label: "Call a workflow a provider exposes",
          args: { callerAppId: "@example/consumer", appId: APP_ID, workflow: "triage", input: { query: "open issues" } },
          outcome: "Runs the workflow like `workflow_run_file` and waits; returns `{ok: true, output, runId, durationMs}`.",
        },
        {
          label: "Start a workflow without waiting",
          args: { callerAppId: "@example/consumer", appId: APP_ID, workflow: "triage", wait: false },
          outcome: "Returns `{ok: true, status: \"running\", runId, durationMs}` once the run has started; read it with `workflow_status {runId}`, cancel it with `workflow_cancel`.",
        },
      ],
      returns: "`output` of the workflow and its `runId`, or `status: \"running\"` and the `runId` when `wait` is false or the wait bound was reached first; failures carry an `errorCode` (`token-invalid`, `caller-mismatch`, `caller-missing`, `declaration-refused`, `not-declared`, `workflow-not-allowed`, `version-mismatch`, `host-too-old` (the provider needs a newer agentproto), `data-unavailable`, `data-missing`, ...).",
      pitfalls: [
        "The caller must list the provider in `requires.apps` with the workflow in its allowlist, and the provider must list it in `exposes.workflows`.",
        "The calling app is proved by the call token the daemon gave the app's tool (send it in the `x-agentproto-app-call` header of the `/mcp` request; `callerAppId` is then optional and a different value is refused), or by the workflow the call comes from. A token that is not valid is refused, never read as no token. Without either, `callerAppId` is only a declaration: counted, and refused when the operator sets `tools.appCallDeclared` to `on`.",
        "The session behind a token stays behind the run the call starts: its explicit refusals and the rules written for it judge the provider's tools as if it called them. The provider's tools are told the calling app by `AGENTPROTO_CALLER_APP_ID` and `AGENTPROTO_CALLER_APP_PROVED` (`1` proved, `0` declared, both absent when no app called), set by the daemon and never taken from its own environment.",
        "`wait` defaults to true. `timeoutMs` defaults to 60000 and is capped at 300000; a bound reached while the run is still going returns `{ runId, status: \"running\" }` instead of an error, so the run is never lost: read it with `workflow_status`.",
        "The provider's data root must carry its marker: `data-unavailable` (no marker or a foreign one) and `data-missing` (initialized data dir or its marker gone) refuse the call before the workflow starts.",
      ],
      aip: [53],
    },
  },
})

export const appDataToolDoc = defineToolFamilyDoc({
  family: "app-data",
  title: "App data, state ledger and external reads",
  summary:
    "Read and write an installed app's own data files, read its append-only stage ledger, and read files from the extra roots the operator granted it. Every read and write runs behind the AIP-53 availability guard: the app's data root (and the state root) must carry the marker the host initialized it under.",
  whenToUse: [
    "Store or fetch a JSON or text file that belongs to one app, without knowing where its data directory is.",
    "Check where an app's pipeline stands (stages, gates, approvals) from its state ledger.",
    "Read a text file from a folder outside the app that the operator explicitly granted it.",
  ],
  workflow: [
    "Use the `appId` from `app_list`; paths are always relative to the app, never absolute. Everything that runs for the app - its services, the sessions `app_run` spawns, and the tool and gate steps of its workflows - receives the same resolved data dir in its environment as `AGENTPROTO_APP_DATA_DIR`, so code that runs for the app reads its data there instead of a hard-coded `<appDir>/data` (AIP-53 data plan).",
    "`app_data_list` shows what exists, `app_data_read` and `app_data_write` move one file each.",
    "`app_state_get` gives the folded snapshot plus recent events; `app_state_list` filters the raw events.",
    "For files outside the app, `app_external_list` then `app_external_read` with a `root` copied exactly from the app's granted roots.",
    "A refusal naming `APP_DATA_UNAVAILABLE`, `APP_DATA_MISSING` or `APP_DATA_CONFLICT` is the availability guard: the app's data root carries no marker (or a foreign one), or an initialized app's data dir or its marker is gone. Nothing is created or recreated; the operator initializes the root with `agentproto app data init-root <path>` (the data root, the state root, or any parent of them) or restores the data. `app_data_relocate` moves the whole dir (copy, never move) and `app_data_purge` deletes a retired one - the only deleting verb of the plane.",
  ],
  cliCommands: [
    {
      verb: "app",
      command: "agentproto app data init-root /volumes/app-data",
      note: "The ONE operator command that marks a data root: writes `.agentproto-data-root.json` (a fresh root id) at the path, idempotent, never overwritten by a re-run. The daemon never creates the root marker itself.",
    },
    {
      verb: "app",
      command: "agentproto app data relocate <appId> --to /volumes/app-data/<id>",
      note: "`agentproto app data relocate <appId>` is `app_data_relocate`; also `--rollback [--discard-new]`, and `agentproto app data purge <path> [--yes]` is `app_data_purge`.",
    },
  ],
  seeAlso: ["app", "ap-apps"],
  tools: {
    app_data_list: {
      effect: "read",
      examples: [
        { label: "List the data root", args: { appId: APP_ID }, outcome: "Entries `{name, type, size}`; a missing directory returns an empty list, not an error." },
        { label: "List a subdirectory", args: { appId: APP_ID, dir: "jobs", limit: 20 }, outcome: "One page of at most 20 entries with `nextCursor` when there are more." },
      ],
      returns: "Entry names to build `path` for `app_data_read`; `nextCursor` for the next page.",
      pitfalls: [
        "Paths that escape the data root or the app source dir are rejected.",
        "The marker files `.agentproto-data-root.json` / `.agentproto-app-data.json` are listed, not hidden (an operator can see that a root is marked), but cannot be read or written through the plane.",
        "Listing the parent of a `secret` DATA.md entry still shows the entry's name (it ships in DATA.md), but listing the secret subtree itself is refused with `APP_DATA_SECRET`.",
      ],
    },
    app_data_read: {
      effect: "read",
      examples: [
        { label: "Read a JSON file", args: { appId: APP_ID, path: "state.json" }, outcome: "Returns `{appId, path, exists: true, content}` with `content` already parsed." },
      ],
      returns: "`exists` and `content`; a missing file gives `exists: false`, not an error.",
      pitfalls: [
        "Non-JSON files come back as raw text.",
        "The legacy source-dir fallback only applies while the app's recorded data dir still sits under its code dir (a pre-data-plan install); for every app whose data lives outside it, no read resolves under the code dir any more.",
        "An unavailable data root (no marker, or a marker naming another root) is refused with `APP_DATA_UNAVAILABLE` before anything is read or created.",
        "A never-initialized app reading a dir that already holds foreign data (a marker naming another app or root, an unreadable marker, or files without one) is refused with `APP_DATA_CONFLICT` instead of serving it.",
        "A path under a `secret` entry of the app's DATA.md dictionary is refused with `APP_DATA_SECRET`: secret entries (typically the app's own credential) are never returned to an agent.",
      ],
    },
    app_data_write: {
      effect: "write",
      examples: [
        { label: "Write a JSON file", args: { appId: APP_ID, path: "state.json", content: { step: 2 } }, outcome: "Writes pretty-printed JSON atomically (temp file then rename); returns `{appId, path, size}`." },
        { label: "Write a text file", args: { appId: APP_ID, path: "notes/todo.md", content: { text: "- ship it" } }, outcome: "Writes the raw text, creating `notes/` as needed." },
      ],
      returns: "`size` in bytes of what was written.",
      pitfalls: [
        "In an agentproto home only what `docs/reference/protected-files.md` names is written, even for an app whose data dir lies elsewhere in it: `no tool writes there`.",
        "For non-`.json` paths pass `{ text }` or a plain string; for `.json` paths the value is stringified, so do not pre-serialise it.",
        "Writing is what first-initializes an app's data dir when its root is marked: the dir is created, `.agentproto-app-data.json` written into it and the root id recorded on the install. An unmarked root is refused with `APP_DATA_UNAVAILABLE`; a data dir that exists with files but no marker is refused with `APP_DATA_CONFLICT` and never overwritten.",
        "A path that resolves outside the data dir through a link is refused (`traversal`), including a new file under a linked folder and a link that points nowhere; the check is repeated just before the write.",
        "A write whose top-level entry is not declared in the app's DATA.md is logged and allowed under `enforce: warn` (the default; the result carries a `warning`), and refused with `APP_DATA_UNDECLARED` under `enforce: strict`.",
      ],
    },
    app_data_migrate: {
      effect: "write",
      examples: [
        { label: "Import legacy job-app data", args: { appId: APP_ID }, outcome: "Rewrites `ranked-jobs.json` and `dossiers/` into `jobs/`, `rankings/`, `applications/` and `state.json` under the data dir." },
        { label: "Force a second run", args: { appId: APP_ID, force: true }, outcome: "Runs again even if it already reported `alreadyMigrated`." },
      ],
      returns: "A summary of the migration, or `alreadyMigrated`.",
      pitfalls: ["Only meaningful for the legacy job-app layout; for any other app it has nothing to import.", "Runs behind the availability guard like every other write."],
    },
    app_data_relocate: {
      effect: "write",
      examples: [
        { label: "Relocate to an explicit dir", args: { appId: APP_ID, to: "/volumes/app-data/code-team" }, outcome: "Copies the data dir there, verifies it byte for byte, switches the record once, renames the source `<source>.migrated-<date>` (kept intact); returns the new `dataDir`, `previousDataDir` and `retiredDataDir`." },
        { label: "Roll back", args: { appId: APP_ID, rollback: true }, outcome: "Switches the record back to `previousDataDir` - refused, naming the added/changed files, if the target received a write since the switch; `discardNew: true` abandons them." },
      ],
      returns: "The relocation report (`dataDir`, `previousDataDir`, `retiredDataDir`, `stateDir` moves, file counts, `pathCheck`), or the rollback result (`dataDir`, `displacedDataDir`, `discarded`).",
      pitfalls: [
        "A copy, never a move: the source stays readable until `app_data_purge` removes it; a failed copy loses nothing and switches nothing. A folder it would copy from, rename or fill (data or state, rollback included) that the home rule of `docs/reference/protected-files.md` does not open is refused: `no tool writes there`.",
        "Refuses a busy app (running service, live run, agent session), a target whose data root is not initialized, and takes a per-app lock: a second relocation of the same app - or a second daemon - is refused, not merged.",
        "An escaping symbolic link in the source (it resolves outside the tree) blocks the whole relocation, every link named; `-wal`/`-shm` SQLite sidecars travel as ordinary files.",
        "`pathCheck` in the report is a read-only look at the copied `.json`/`.jsonl` files: a `../` value that opened something from the old place and no longer does, or an absolute path into the old dir, is listed with file and field (`warnings`, `warningCount`, `message`). Nothing is rewritten and the move is never blocked: the runtime does not know what an app's fields mean, so the app or the operator fixes them. `cut` says the check stopped early (file or time limit); big files and invalid JSON are skipped, counted in `skippedFiles`. Relative paths an app resolves from its own code dir are not covered.",
        "Without `to`, the target is the configuration-named location (`apps.dataDirs.<appId>`, else `<root>/<encoded id>`). Not available to a session of an app.",
      ],
    },
    app_data_purge: {
      effect: "write",
      examples: [
        { label: "Delete a retired dir", args: { path: "/volumes/app-data/code-team.migrated-20261202T1015", confirm: true }, outcome: "Deletes the retired dir permanently and clears the relocation journal entry." },
      ],
      returns: "`{path, deleted}` - `deleted: false` for a path that already does not exist.",
      pitfalls: [
        "A dir that the home rule of `docs/reference/protected-files.md` does not open is refused (`no tool writes there`).",
        "The only verb of this plane that deletes data, and only a RETIRED dir: it refuses an installed app's active data or state dir and a busy app.",
        "`confirm: true` is required; with a backup root configured, an unverifiable backup freshness refuses the purge (nothing is deleted).",
        "Not available to a session of an app.",
      ],
    },
    app_state_get: {
      effect: "read",
      examples: [{ label: "Snapshot and last events", args: { appId: APP_ID, tail: 10 }, outcome: "Returns `{appId, snapshot, events}` with the last 10 events (default 20); a missing ledger gives an empty snapshot." }],
      returns: "`snapshot` (stage state folded from the events), `events`, and `malformedLines` when the ledger has unreadable lines.",
      pitfalls: ["The state ledger lives under the app's state root, guarded like the data root: an unmarked (or foreign-marked) state root refuses with `APP_DATA_UNAVAILABLE`."],
    },
    app_state_list: {
      effect: "read",
      examples: [
        { label: "Gate reports for one stage", args: { appId: APP_ID, stage: "build", kinds: ["gate-report"] }, outcome: "Matching events in append order, with `total` events in the ledger." },
        { label: "Since a time", args: { appId: APP_ID, since: "2026-01-01T00:00:00.000Z", limit: 50 }, outcome: "Events at or after that instant, at most 50 (default 100)." },
      ],
      returns: "`events[]` (`id`, `ts`, `stage`, `item?`, `kind`, `by`, `payload`) and `total`.",
      pitfalls: ["`kinds` values: `stage-started`, `gate-report`, `approval`, `stage-done`, `blocked`, `note`."],
    },
    app_state_append: {
      effect: "write",
      examples: [
        {
          label: "Record a human approval",
          args: { appId: APP_ID, event: { stage: "review", kind: "approval", by: "human", payload: { approved: true, who: "reviewer" } } },
          outcome: "Appends one line to the ledger and returns `{appId, event}` with the daemon-assigned `id` and `ts`.",
        },
      ],
      returns: "The stored `event`.",
      pitfalls: [
        "Agents cannot call it: it is stripped from agent sessions and meant for the daemon runner and explicit UI actions.",
        "The payload is checked per kind: `gate-report` needs `{ok, exitCode}`, `approval` needs `{approved, who}`, `blocked` needs `{reason}`.",
        "Do not list it in an app's `ui.tools` unless a human approval action genuinely needs it.",
        "Runs behind the state-root availability guard; like `app_data_write`, a first append can initialize the app's state root when it is marked.",
      ],
    },
    app_external_list: {
      effect: "read",
      examples: [{ label: "List a granted root", args: { appId: APP_ID, root: "/path/to/granted-root", path: "reports" }, outcome: "Entries `{name, isDirectory, size}` under `reports`, paged like `app_data_list`." }],
      returns: "Entry names to build `path` for `app_external_read`.",
      pitfalls: [
        "`root` must equal, character for character, one of the app's granted `externalReadRoots`; the operator grants extra ones in `apps.readGrants` of the daemon config.",
        "Read-only: there is no write or delete counterpart.",
      ],
    },
    app_external_read: {
      effect: "read",
      examples: [{ label: "Read one file", args: { appId: APP_ID, root: "/path/to/granted-root", path: "reports/summary.json" }, outcome: "The file as UTF-8 text, or parsed for `.json`." }],
      returns: "The file content.",
      pitfalls: ["Only `.json .md .txt .csv .url .yaml .yml` and files under about 2 MB; anything else (PDF, image) is refused and must be fetched over `GET /apps/:appId/external-blob?root=&path=`."],
    },
  },
})

export const appUiToolDoc = defineToolFamilyDoc({
  family: "app-ui",
  title: "App UI bridge: tools, links, tunnels, exports",
  summary:
    "The tools behind an installed app's panel: the allowlisted tool dispatcher, Telegram-gated links, public tunnels, and export of an app's artifact or skill.",
  whenToUse: [
    "Call a tool the app lists in `ui.tools`, the way its panel does.",
    "Give a Telegram user a link to one app panel or session, or expose an app's UI on a public URL.",
    "Fetch an app's artifact HTML or its skill files so a host agent can install them.",
  ],
  workflow: [
    "The panel itself is mounted as a per-app tool `app_ui_<slug>` (one for each installed app that ships a `ui` block); it is generated, not listed here.",
    "A loopback daemon can enable browser operator sessions for exact app IDs in `AGENTPROTO_OPERATOR_APPS` (comma-separated). From an authenticated running session, request `app_ui_<slug>` with `view: \"operator\"` to open a short-lived URL for that app. The browser sends the fragment token on same-origin requests in `x-agentproto-app-operator` and removes it from the URL. Its tool lists and session grants still apply.",
    "From a panel or a script, `app_tool_call {appId, tool, args}` runs one allowlisted tool.",
    "To share a panel: a paired device's permanent `/d/<route>/apps/<app>/ui/…` route is the link a person gets (`app_link_mint` returns it as `url`); a tunnel is only the fallback when no device is paired.",
  ],
  cliCommands: [
    {
      verb: "app",
      command: "agentproto app tunnel /path/to/app",
      note: "Tunnels an app's UI port; the CLI twin of `app_tunnel`.",
    },
  ],
  seeAlso: ["app", "ap-import-mcp", "ap-tunnels"],
  tools: {
    app_tool_call: {
      effect: "external",
      examples: [
        { label: "Call an allowlisted daemon tool", args: { appId: APP_ID, tool: "session_list", args: {} }, outcome: "Dispatches that tool and returns its result." },
        { label: "Call an imported MCP tool", args: { appId: APP_ID, tool: "imported:docs/search", args: { query: "pairing" } }, outcome: "Dispatches through the imported MCP server `docs`, like `mcp_imported_call`." },
      ],
      returns: "The called tool's own result.",
      pitfalls: [
        "`tool` must be in the app's `ui.tools` allowlist; `app_link_mint` cannot be called this way even if listed, and a tool in `ui.pageTools` is reserved to the app's own page and refused here, with or without a session (docs/reference/page-only-tools.md). A paired device reaches only that list (plus the discovery listings), never the app's `exposes.tools`, whatever `defaults.apps.exposedTools` says.",
        "Bundled tools respect their declared approval class. Calls that need human approval are refused when the approvals engine is unavailable; named policies fail closed until a policy resolver is configured.",
        "Approval previews are size-limited and redact fields by name; never place a secret in a field that does not identify it as a secret. The default approval wait is 45 seconds; hosts can set `appToolApprovalTimeoutMs`. From the page of a registry owner, the card stays open for 10 minutes.",
        "Under a scoped link token the app's `ui.toolScope` entries are the whole allowlist and pin some arguments, and the token never reaches another app. `window.McpApp.callTool` cannot target another app. `callAppTool(appId, tool, args)` can, for a tool the app lists in `ui.crossApp` that the target exposes (a `write` tool must also be in the target's own `ui.tools`, `approve` is refused); the target's own gates apply. A page's own same-origin `fetch` to `POST /apps/<appId>/tool-call` still reaches that app's `exposes.tools` as before (see docs/reference/screen-reads-another-app.md).",
        "Called from a session, the session reaches the app: an imported tool receives it as the `x-agentproto-caller-session` header, and a bundled TOOL.md CLI driver as `AGENTPROTO_CALLER_SESSION_ID` when it lists that name in `sandbox.env.pass`. A driver can also list `AGENTPROTO_APP_APPROVAL_ID` to receive the consumed approval receipt, and `AGENTPROTO_APP_CALL_TOKEN` to receive a call token that lives only as long as the call (see `docs/reference/approvals-aip7.md`). Under an `ask` rule the daemon can skip its own card when the app already holds a yes. That needs a driver that takes the token and a proved caller session. The tool must also declare `approvalId` as a top-level input. By declaring it, the tool commits to consume the named approval with the content it is about to run, before acting, and to refuse otherwise. The call then passes `approvalId`, naming the approval its app obtained for this tool (opened with this tool's target). The daemon holds that approval for the call instead of opening a second card. Without the name, or when it does not fit, the daemon opens its own card.",
      ],
    },
    app_link_mint: {
      effect: "external",
      examples: [
        { label: "Link to one session", args: { appId: APP_ID, sessionId: "sess_example", telegramUserId: "123456789" }, outcome: "Returns `{linkToken, exp, appId, sessionId, telegramUserId}`; openable for 1 hour by default." },
        { label: "Link scoped by a claim", args: { appId: "@agentproto/session-chat", claims: { approvalId: "a1" }, telegramUserId: "123456789", ttlMs: 600000, sessionTtlMs: 900000 }, outcome: "Pins `$link.approvalId` for the app's tool scope; the link lasts 10 minutes and the session after it 15. An `approvalId` claim is only accepted for the approval page app." },
      ],
      returns:
        "`linkToken` to embed in the link the bot sends, and `exp`. When a device is paired and a public base is known, also `linkKind: \"device\"` and the permanent `url` (`/d/<route>/apps/<appId>/ui/<path>`); otherwise `linkKind: \"token\"` and a `fallbackReason`.",
      pitfalls: [
        "Give a `sessionId`, a non-empty `claims` map, or both. With the host app link policy enabled, this tool directs the caller to the paired browser.",
        "The app must declare a non-empty `ui.toolScope`.",
        "Defaults: link valid 1 hour before auth, resulting session 30 minutes, bot alias `default`.",
        "The token alone grants nothing; see the human gate.",
        "One rule for share links: the permanent device route wins; the tunnel/token is only the fallback. Pass `deviceId` + `publicBase` (or have the host wire them) to get the permanent `url`. Not available to a session of an app.",
      ],
      humanGate: {
        when: "Always: the link is useless until its opener authenticates.",
        action: "The Telegram user named in `telegramUserId` opens the link in their Telegram Mini App; the daemon verifies their `initData` against the stored bot token. Any other account is refused.",
      },
    },
    app_tunnel: {
      effect: "external",
      examples: [
        { label: "Stable hostname for an app's UI", args: { dir: "/path/to/app", hostname: "app.example.com" }, outcome: "Creates a `cloudflare-named` tunnel to the app's `ui.port`; returns `{tunnelId, url, provider, targetPort, stable: true}`." },
        { label: "Stable hostname and a session deep link", args: { targetPort: 4310, hostname: "app.example.com", session: "sess_example" }, outcome: "Uses the registered named-tunnel credentials; the result adds `sessionLink` (`<url>/s/<sessionId>`)." },
      ],
      returns: "`tunnelId` (for `tunnel_list` and `tunnel_delete`), `url`, `stable`, and `sessionLink` when `session` was given.",
      pitfalls: [
        "Give `dir` (read its `ui.port`) or `targetPort`; `targetPort` wins.",
        "A stable `hostname` is the default; with neither `hostname` nor `provider` the call is refused so a live view never gets an ephemeral URL.",
        "`provider: \"cloudflare-quick\"` still works but only explicitly; the result is `stable: false` with a warning.",
        "Private by default; `public: true` removes the access guard, so use it only for content that is public.",
        "`ttl` (`1h`, `24h`, `7d`) is ignored when `public: true`. Not available to a session of an app.",
      ],
    },
    app_artifact_get: {
      effect: "read",
      examples: [{ label: "Fetch an app's artifact", args: { appId: APP_ID }, outcome: "Returns the artifact HTML for the host agent to publish through its own artifact tool." }],
      returns: "The artifact HTML; an error when the app has no artifact.",
      pitfalls: ["The daemon only exposes the content; it never writes the host's manifest."],
    },
    app_skill_get: {
      effect: "read",
      examples: [{ label: "Fetch an app's skill files", args: { appId: APP_ID }, outcome: "Returns every UTF-8 file of the app's skill folder; binary files are skipped with a warning." }],
      returns: "The skill files with their contents.",
      pitfalls: ["Errors when the app has no skill. The daemon never installs the skill itself."],
    },
    app_session_tree: {
      effect: "read",
      examples: [{ label: "Live sessions only", args: { onlyAlive: true }, outcome: "The nested session tree the live-session panel draws." }],
      returns: "`{ tree }`.",
      pitfalls: ["App-only: hidden from the model's tool list. Agents should use `session_tree`."],
    },
    app_session_events: {
      effect: "read",
      examples: [{ label: "Events after a cursor", args: { sessionId: "sess_example", since: 120, limit: 100 }, outcome: "Events with `seq` greater than 120, at most 100 (default 500), plus the next cursor." }],
      returns: "`events` and `nextSeq` to pass as the next `since`.",
      pitfalls: ["App-only: hidden from the model's tool list. For a transcript read `session_transcript`."],
    },
  },
})
