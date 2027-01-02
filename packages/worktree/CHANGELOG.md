# @agentproto/worktree

## 0.32.0

### Minor Changes

- 10b8b9d: `worktree gc` now says why it keeps each worktree. Every held plan entry and apply outcome carries `heldBecause` (open PR, uncommitted changes, commits beyond the merged PR, unmerged commits, and so on), where most used to be a bare `held`. A worktree locked with `git worktree lock` is now held as `locked`, with the reason given to git, instead of ending as `failed`; the reviewed and leftover passes leave it alone too.
- e34144d: Worktrees can leave as soon as their pull request ends. Set `worktrees.gcOnPrEnd` to `true` (default `false`) and, when a watched PR is merged or closed, the daemon runs `worktree gc` on the worktree of that PR's head branch only. Every gc guard applies (never `salvageDirty`, never a forced removal), plus a 2 h idle floor and an open-file check (`lsof`); any error keeps the worktree, and one retry follows after the idle window. The scheduled sweep stays the catch-all.

  `worktree_gc` and `POST /worktrees/gc` accept `onlyBranches` to restrict a run to the worktrees on those branches. The gc engine also takes `refuseRemoval`, a last veto before a removal, and the sentinel runtime an `onEvent` observer.

  Every daemon gc run (the scheduled sweep included), `agentproto worktree gc` and the session-exit reclaim now keep a worktree an installed app runs from. An `apps.json` that is there but unreadable stops the removal, with the reason.

### Patch Changes

- abf2e9e: The daemon's tools that write at a path their caller chose (file tools, app data, data dir placement, `review_export`, `workflow_publish`, the doctype verbs) refuse the host's access records, their journal, and `config.json` with its lock, and any removal or move of a folder that contains them. `worktree_gc` keeps a worktree that holds them. `createMcpServer` takes an `assertWritable` option for the doctype verbs.
- Updated dependencies [19ff781]
- Updated dependencies [32ef6af]
- Updated dependencies [c96b589]
- Updated dependencies [8a36b4a]
  - @agentproto/session-presets@0.7.6
  - @agentproto/workflow-runtime@0.27.0

## 0.31.0

### Minor Changes

- b3fc955: Worktree gc rules accept `mergedIdleHours`: a finished worktree (PR merged, tree clean, no session) can leave after a short idle window while everything else still waits for `minIdleHours`. The maintain report now lists why worktrees are held and flags a pass that removes almost nothing from a large pool.

  Gc now backs up machine-local files (`.env*`, `*.local.json`) that differ from the main checkout before it removes a worktree, and keeps the worktree if the backup fails.

### Patch Changes

- 39bc96b: A tool call served by a CLI driver is now bounded by a deadline the driver owns,
  and a call that reaches it says so.

  A bundled tool runs through its DRIVER.md's CLI driver, which had no deadline of
  its own: `runTool` aborted the signal at the tool contract's `timeout_ms` (30 s
  by default) and the driver answered with the stopped child's exit code, so the
  caller read `exit code 1` — not the tool, not the delay, not the child's last
  words. A provider that never watched its signal could hold its caller forever,
  since `runTool` awaited the dispatch without racing the abort.

  - `@agentproto/driver-cli`: new `DEFAULT_CLI_CALL_TIMEOUT_MS`, the documented
    default AIP-53's "Call timeout" asks a host to have. It sits at 30 minutes
    rather than at the spec's minute floor because the driver cannot see the work
    behind a call nobody bounded: bundled tools, tools `create_tool` generates and
    third-party tools all arrive with no `timeout_ms`, a bundled id may not declare
    one in its APP.md (AIP-53 reserves that field for `imported:` ids), and
    `timeout_override_ms` may only narrow (AIP-30). A shorter default would cut an
    install, a build, a download or an index whose author had no way to ask for
    more; a tool that knows its own duration narrows or widens it with `timeout_ms`,
    and that declaration wins. One call gets one deadline — the one `runTool`
    computes and hands over as `deadlineMs`, or the driver's own
    `timeoutOverrideMs`, or the constant. At the deadline the whole process group is
    stopped (SIGTERM, then SIGKILL for a survivor) and the call rejects with a
    `CliDriverError` of code `timeout` naming the tool, the delay, the child's last
    few lines of output, and the declaration that lifts the ceiling.
  - `@agentproto/driver`: `runTool` enforces the ceiling itself instead of
    trusting the provider to honour its abort — a provider that ignores the signal
    still answers its caller with `tool '<id>' timed out after <ms> ms`. **A ceiling
    applies only when one is declared** (contract, implementation, driver, or the
    host's per-call `timeoutMs`); an undeclared one is not a bound, so a provider
    whose work legitimately runs long — a search, a download, a provision, a card
    waiting on a person — is not cut by a default nobody asked for. New optional
    `timeoutMs` on `runTool` and `deadlineMs` on `ExecuteArgs`.
    `timeout_override_ms` now narrows the contract ceiling instead of replacing it,
    as AIP-30 states.
  - `@agentproto/tool`: `defineTool` no longer invents a 30 s ceiling;
    `ToolHandle.timeoutMs` is `undefined` unless the author declared one. The
    field's meaning is unchanged for contracts that do declare it.
  - `@agentproto/runtime`: an app's bundled tool call that may detach into a
    background job keeps the raised ceiling a detachable call gets everywhere else,
    instead of being cut at its contract's `timeout_ms` once nobody waits on it.
  - `@agentproto/worktree`: `worktree.provision`, `worktree.run-gate`,
    `worktree.run-script` and `worktree.start-service` now declare a 30-minute
    ceiling instead of inheriting the tool contract's 30-second default, which a
    provisioning that waits five minutes in the scheduler queue and then installs
    could never meet once `runTool` enforced its own ceiling.
  - `@agentproto/apps`: `mailtriage.rules.get` and `mailtriage.run.list` — the two
    reads a screen waits on — declare a 30-second ceiling instead of taking the
    driver's long default, so a stuck read answers quickly while the default stays
    permissive for work nobody described.

- 73adb50: Worktree gc no longer counts an ignored directory that contains no file as data to keep, so a merged worktree left with only an empty scratch directory can be removed.
- Updated dependencies [39bc96b]
- Updated dependencies [17ba0d3]
  - @agentproto/driver@0.7.0
  - @agentproto/tool@0.9.5
  - @agentproto/workflow-runtime@0.26.1

## 0.30.2

### Patch Changes

- 179b4ed: Maintenance never touches `canary/*` branches: `branch gc` does not list them, `worktree gc` holds a worktree on one (`canary-branch`, at plan and apply time, prunable ones included), and `resolveLeftovers` refuses to park or publish them. The CLI labels the new hold reason. Canary branches and their PRs are read-only evidence for full-main CI runs.
- Updated dependencies [fae136d]
- Updated dependencies [1ba82aa]
- Updated dependencies [16ee026]
  - @agentproto/driver@0.6.2
  - @agentproto/tool@0.9.4
  - @agentproto/workflow-runtime@0.26.0

## 0.30.1

### Patch Changes

- 659292b: Creating several worktrees of one repository at the same time no longer fails with "could not lock config file .git/config: File exists". `worktree.provision` now retries for a few seconds when another process holds the lock, never removes that lock, and no longer leaves the new branch behind when it gives up.
- Updated dependencies [dba8709]
- Updated dependencies [d5d564c]
- Updated dependencies [c87d68b]
- Updated dependencies [57c159d]
  - @agentproto/workflow-runtime@0.25.0
  - @agentproto/tool@0.9.3
  - @agentproto/driver@0.6.1

## 0.30.0

### Minor Changes

- e0814b7: Worktree gc rules are now layered and composable: built-in defaults → host `~/.agentproto/gc-rules.json` → the repo's `worktree.gc` in `agentproto.json` (`ignoredArtifacts` additive, `replaceIgnoredArtifacts`, `minIdleHours`, `activeMinutes`). `minIdleHours` is measured on the last commit and tracked/untracked file mtimes, never the git index or fetch writes. Artifact patterns accept relative path globs (`envs/**/.env.local`), `.pnpm-vstores` and `.husky/_` join the defaults, and the ignored-mtime walk no longer descends into nested `.git`. `worktree_gc`, `POST /worktrees/gc` and `agentproto worktree gc` all apply the layers; explicit inputs still win.
- cf3a2a8: `maintain --resolve-leftovers` no longer waits a flat 48 h before it settles a worktree. The wait now follows how the last agent session in it ended: 1 h when it was marked completed, 6 h when it was stopped and its parent is closed or it had none, 24 h when it may resume (parent still open, turn cut short, daemon restart, idle reap, crash, usage cap), and 48 h when no agent session is known. It counts from the last change or the session's end, whichever is later. A repo's `gc.minIdleHours` still wins when set. A worktree left alone says which wait applies and why. `@agentproto/worktree` exports `leftoverIdleRule` and `LEFTOVER_IDLE_HOURS` in place of `DEFAULT_LEFTOVER_IDLE_HOURS`.
- b5782a3: `maintain` can now settle the work stopped sessions leave behind, not only report it. With `applyMerged` and the new `resolveLeftovers` (CLI: `--apply-merged --resolve-leftovers`), a worktree idle for 48 h with uncommitted changes or a detached HEAD is committed on a branch, locally, so the next run can review it; a tip the reviewer called `salvage` is pushed, opened as a draft PR (`maxDraftPrs`, default 5 per run) and its worktree removed, branch kept.

  Nothing is pushed or committed when it may hold a secret, unpushed work never goes to a public repository, and a PR somebody closed is not reopened. The report gains a "Leftovers" section with what was settled, what waits, and one short "Needs your answer" list. `worktree_gc` exposes the same pass as `leftovers` and `maxNewPrs`; `@agentproto/worktree` exports `resolveLeftovers`. Off by default.

### Patch Changes

- bf257ba: Worktree gc with an idle window (`minIdleHours`) reads file ages on a worker thread instead of the caller's event loop, which the scan kept about 90% busy. The scan also stops when a worktree's classification deadline fires. A worktree whose file list or files cannot be read is now held instead of being judged on its last commit alone.
- d1a7d07: Decode child process output as a stream instead of chunk by chunk. A file name with a multi-byte character cut between two chunks came out garbled, so worktree gc could look up a name that does not exist and miss a recent write to that file.
- Updated dependencies [b3dc64e]
- Updated dependencies [19245c8]
- Updated dependencies [957b861]
- Updated dependencies [933276c]
- Updated dependencies [0de520a]
  - @agentproto/driver@0.6.0
  - @agentproto/workflow-runtime@0.24.0

## 0.29.0

### Minor Changes

- 5fb7885: Warn when worktree provisioning uses a shallow source checkout, and expose the source checkout shallow flag in worktree status output.
- 8429fab: Regular daemon worktree provisioning now starts sessions as soon as sources are ready and runs dependency installation and `worktree.setup` in the background through `worktreePreparation`. A failed dependency installation leaves `sources: ready`, exposes `deps: failed` with an actionable message, and no longer fails provisioning. Command-guard admission waits release the provisioning scheduler slot and re-acquire it before the guarded command runs.

## 0.28.0

### Minor Changes

- c2c4620: Per-worktree session env file (`<git-dir>/agentproto/session.env`). `worktree.provision` creates it empty before the setup hooks run and hands every hook its path in `AGENTPROTO_SESSION_ENV_FILE`; a hook appends `KEY=VALUE` / `export KEY=VALUE` lines (GitHub Actions' `$GITHUB_ENV`, scoped to one worktree). Every local agent session the daemon spawns with a cwd inside that worktree gets the parsed vars merged into its child env, layered between the ambient `process.env` and the caller's explicit env, with the identity vars still last. Reserved keys (`AGENTPROTO_*`, `PATH`, `HOME`, `NODE_OPTIONS`) are dropped by the parser.

### Patch Changes

- Updated dependencies [0831b96]
- Updated dependencies [2175136]
  - @agentproto/driver@0.5.0
  - @agentproto/workflow-runtime@0.23.2
  - @agentproto/tool@0.9.2

## 0.27.0

### Minor Changes

- e3f1d04: Allow host-configured worktrees to start a session once sources are ready while dependencies and TypeScript outputs prepare in the background. Expose preparation status in session views and add `agentproto worktree wait` for dependent commands.

### Patch Changes

- 40456cc: Serialize guarded package installations across daemons, record queue and execution times, and make command admission refusals terminal for worktree setup. Emit a single slow-provisioning event after five minutes, including scheduler wait.
- a11aa6f: Internal reorganisation: the orchestration and automation modules of the runtime source move into `orchestration/` and `automation/` folders, the deep imports that pointed at them are updated, and the package docs that cite those paths follow. No behaviour or public export change.
- c2bcc0c: Move the runtime session cluster into `sessions/`, `spawn/` and `lifecycle/` folders; imports updated, no behaviour change.
- 954ec48: Group the runtime's tool framework into `tools/` and its authorization model into `permissions/`. Pure move: no behaviour change, no shim at the old paths; the internal import paths in the CLI, the Claude Code adapter and two reference docs follow the new locations.
- 97e295f: Sessions that start from prepared sources are reclaimed on exit again, once their background preparation has stopped. An opted-in `sourcesFirst` that cannot apply (dependency or clone settings, committed setup hooks) now says so in the setup output. The agent tool doc mentions `worktreePreparation` and `agentproto worktree wait`.
- Updated dependencies [878e09b]
  - @agentproto/driver@0.4.9
  - @agentproto/workflow-runtime@0.23.1

## 0.26.0

### Minor Changes

- 2e32e63: Command guard: heavy local commands now queue on host health and machine-wide slots instead of only being refused.

  - Host health in the shim: besides the host guard marker and the 1-minute load, memory exhaustion (swap and available RAM both past `HOST_MEM_PRESSURE_LIMITS`, the limits `agentproto host health` grades `mem pressure` CRIT on) counts as saturated. The shim measures it itself with the parsers `host_load` uses (`hostMemoryParsers`), and fails open.
  - Queue: in `active` mode a heavy command on a saturated host, or with every slot taken, waits (one stderr line naming the reason and the holders), re-checking health, up to the max wait, then exits 1. N slots machine-wide through the same crash-safe lock `pnpm gate` uses (`machine-slots.mjs`). Settings: `AGENTPROTO_COMMAND_GUARD_SLOTS` / file `slots` (default 2), `AGENTPROTO_COMMAND_GUARD_MAX_WAIT` / file `max-wait` (seconds, default 480). The journal records the slot, wait seconds, swap and RAM.
  - Coverage: shims for `npx`, `turbo`, `tsup`, `tsc` and `vitest` besides `pnpm`, `npm`, `yarn`, including `npx` / `pnpm exec` / `pnpm dlx` forms. Scoped work stays light. A command under an admitted one passes without a slot, by env marker or by an ancestor that holds a slot (turbo strict env).
  - Worktree `depsCmd` and `setup` hooks launched by the daemon run with the command guard PATH and the session id (`commandGuardHookEnv`; new `env` on the provision request and the provision context).
  - Fix: the shim never picks a `*/.agentproto/heavy-gate/bin` entry as the real binary (that shim hands back to the guard, so the two exec each other forever). In tests, `ensureCommandGuardShims` refuses to write outside a temp dir.

- 4d6b4c5: Repo maintenance survives restarts, partial failures and stale clones.

  - `branch_gc` without `base` fetches the remote first, then compares against its default branch (`origin/HEAD`, else an existing `origin/main` or `origin/master`); a repo with none fails with a clear `no base` reason (`BranchGcBaseUnresolvedError`) instead of a raw `rev-parse` error.
  - `branch_gc` holds every `remote` ref (`stale-remote-refs`) when the base remote's fetch failed, or was skipped (new `fetch: false` / `--no-fetch`) and FETCH_HEAD records no fetch of that remote within `maxFetchAgeHours` (default 24, also `--max-fetch-age-hours`). The plan reports it in `remoteFreshness`, and apply re-checks it before any upstream delete.
  - The `maintain` workflow keeps going when the branch or checkpoint plan fails (e.g. a refused `ls-remote origin`): the worktree gc and the report still run, the dependent verify/apply calls are skipped, and the report opens with a "Partial failures" section (also the run output's `failures`).
  - Workflows can set `resumeOnRestart: true`; the runner retries a run of such a workflow that a daemon restart interrupted at the next boot (completed steps replay from the journal). `maintain` opts in.

### Patch Changes

- 6b2ec6a: `worktree_gc` plans finish on large repos. The precious-ignored mtime walk no longer follows symlinks, skips artifact directories and caps the entries it visits; `planGc` classifies each worktree under a deadline (`worktreeTimeoutMs`, default 180 s) that kills its git/gh children, and a worktree that times out or errors is planned `hold` with `holdReason: "classify-failed"` and the reason in `holdDetail`. `gh` calls, GitHub REST requests and PR-head fetches now time out. `worktree_gc_status` and `GET /worktrees/gc/jobs/:id` report `progress` (`done`/`total`) while a job runs.
- Updated dependencies [4d6b4c5]
- Updated dependencies [f60fb39]
- Updated dependencies [d16db37]
  - @agentproto/workflow-runtime@0.23.0
  - @agentproto/driver@0.4.8
  - @agentproto/tool@0.9.1

## 0.25.2

### Patch Changes

- c64c93a: A daemon started with its own `AGENTPROTO_HOME` (a test daemon, a second install) no longer reads or writes the default `~/.agentproto`. Every state path (sessions, sandbox ledger, workspaces and their `RULES.md`, brain ingestion inputs, config, credentials stores, worktree state, the `~/.agentproto/...` defaults of `memory.root`, `sessions.eventsDir`, `apps.dataRoot`...) now derives from one resolved home (`agentprotoHome()`, exported as `@agentproto/runtime/agentproto-home`). The deliberate sharing of other tools' own config and credentials under the user's home (`~/.claude`, `~/.codex`...) stays read-only and is listed explicitly in the isolation test.
- 57ee077: `agent_set_model` now reaches sandboxed sessions: the host forwards a live model switch to the box daemon's own session (the same channel as `agent_interrupt`) instead of answering `not-supported`, so the next turn in a box runs the new model.
- Updated dependencies [57ee077]
  - @agentproto/session-presets@0.7.5

## 0.25.1

### Patch Changes

- aed5434: Worktree provisioning: a `copyGlobs` entry without a wildcard (`.env`, `.mcp.json`, `.claude/settings.local.json`) is now resolved with a single stat instead of walking the whole checkout. A bare filename has an empty base directory, so each such entry used to enumerate every file in the repository (about 1.5 million files on a large checkout), which made the `copy` phase take 10 to 20 minutes per worktree and held a provisioning slot the whole time.

  A wildcard-free pattern that explicitly names `.git` or `node_modules` as a path segment returns no match (those trees are never copied), and a symlinked directory anywhere along the path yields no match, as the walk already did.

## 0.25.0

### Minor Changes

- 8233c72: branch gc: an apply with `includeReviewed` that deletes unmerged refs first writes one `git bundle` of those tips (`restore-<ts>.bundle` next to the restore log, refs first, `^<base>` last), verifies it and checks that every tip is in it. Its path is recorded in the restore log (`bundle`), the apply result and `applySummary.bundle`. If the bundle cannot be written or verified, the apply is refused: every confirmed ref is reported `failed` and nothing is deleted. Before this, deleting an unmerged remote branch left only shas that become unreachable on the remote.
- 784e8a0: Count the daemon's GitHub CLI calls. All daemon `gh` calls now go through one labelled runner factory feeding an `EgressMeter` (bucket per sub-command, `unknown` bucket for unlisted ones), reconciled every 5 minutes against `gh api rate_limit`. `usage_rollup` gains `githubEgress: true` (top callers per bucket plus the unattributed share). `@agentproto/worktree` exposes `setGhExecutor`. `scripts/calibrate-gh-buckets.mjs` is a manual calibration tool.
- a9fed9f: repo-maintenance `maintain`: every `salvage` verdict now ends in an explicit next action instead of waiting forever. The report gets a "Salvage follow-up" section (and the run output a `salvage` list): `pr-candidate` for a verdict at most `salvageStaleDays` (default 14) days old, with the reviewer's proposed PR title (new optional `triage.prTitle` on `branch_gc_verdict`, else `triage.salvage`, else the tip subject) and whether the tip merges cleanly into base (`git merge-tree --write-tree`), `stale-salvage` for an older one. A salvage tip is re-reviewed once when base gained more than `salvageRereviewMoved` (default 100) commits since the verdict (new `verdict.baseMoved` on branch_gc plan entries), since verdicts are keyed by sha only. Report only: no PR is opened and nothing is deleted.
- b513d18: Worktree gc counts gitignored entries that are not reconstructible artifacts as dirt: a worktree holding an ignored directory no artifact pattern explains (`node_modules`, `dist`, `build`, `.turbo`, caches — configurable via `ignoredArtifacts` / `--ignored-artifacts`, `[]` counts everything) now salvages (archived, then removed only under `--salvage-dirty`) or holds instead of being reclaimed as clean, and a salvage archives those ignored entries under `ignored/` with a manifest record.

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- 1af9da1: Review follow-up for the worktree-gc ignored-entries fix: the check-ignore batch is NUL-delimited end to end (a newline inside an ignored path no longer vanishes from the listing), the destructive primitives re-list precious ignored entries before acting (reclaim and reviewed removal refuse on a new entry; salvage re-derives the set at archive time), the recent-write signal walks precious ignored entries too, `*.ext` artifact globs match files only, and the docs state that an explicit `ignoredArtifacts` list replaces the default one.
- Updated dependencies [6bdfb6f]
- Updated dependencies [7982001]
- Updated dependencies [0223ee2]
- Updated dependencies [9cba81e]
- Updated dependencies [b527dc7]
  - @agentproto/tool@0.9.0
  - @agentproto/workflow-runtime@0.22.0
  - @agentproto/driver@0.4.7
  - @agentproto/session-presets@0.7.4

## 0.24.2

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/driver@0.4.6
  - @agentproto/session-presets@0.7.3
  - @agentproto/tool@0.8.2
  - @agentproto/workflow-runtime@0.21.6

## 0.24.1

### Patch Changes

- @agentproto/driver@0.4.5
- @agentproto/tool@0.8.1
- @agentproto/workflow-runtime@0.21.5

## 0.24.0

### Minor Changes

- 72e4161: Worktrees no longer fill the disk with per-worktree pnpm copies. Setup hooks now run against one pnpm store per worktrees pool (`<root>/<repo>/.pnpm-store`, same volume as the worktrees; override with `AGENTPROTO_WORKTREES_PNPM_STORE_DIR`) with `package-import-method=clone-or-copy`, so packages are cloned instead of copied. Removing a worktree also deletes its own out-of-tree pnpm virtual store (only a real directory named like the worktree that looks like a pnpm virtual store and holds no `.git`), and can prune the shared store in the background (opt-in: `AGENTPROTO_WORKTREES_PNPM_STORE_PRUNE=1`). `worktree new` warns when `worktrees.root` is on a nearly full system disk, and the `worktrees.root` help and the worktree README document how to move it.

## 0.23.2

### Patch Changes

- Updated dependencies [da79225]
  - @agentproto/tool@0.8.0
  - @agentproto/driver@0.4.4
  - @agentproto/workflow-runtime@0.21.4

## 0.23.1

### Patch Changes

- Updated dependencies [48a0e38]
  - @agentproto/tool@0.7.0
  - @agentproto/driver@0.4.3
  - @agentproto/workflow-runtime@0.21.3

## 0.23.0

### Minor Changes

- e3f1165: Worktree salvage: an untracked symlink (e.g. to a directory) no longer aborts the salvage with ENOTSUP. The link is recreated in the archive with its target kept verbatim and listed in the manifest (`symlinks`); untracked directories (including nested git repos) are archived recursively, and names git would C-quote are read with `ls-files -z`; non-copyable entries (socket, fifo, device) are listed in `skippedEntries`. A failed salvage now removes the archive directory it created, and `restoreSalvage` recreates files, links and the patch.

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- 89258dd: Weekly dependency refresh (minor-patch).

  Held back: `@mastra/code-sdk` stays at 1.14.0 via a root `pnpm.overrides` entry.

  From 1.16.0, `@mastra/code-sdk` declares `@mastra/core` as a peer (`>=1.80.0`)
  instead of an exact dependency, so pnpm binds it to this workspace's deliberately
  pinned `@mastra/core@1.66.0` — a version whose "exports" map does not define the
  `./knowledge` subpath that code-sdk's dist imports, which makes importing
  `@agentproto/adapter-mastracode-inprocess` (and every CLI test that imports it)
  fail with `Package subpath './knowledge' is not defined by "exports"`. 1.14.0 is
  the resolution this lockfile already proved green, so the hold pins it exactly
  rather than float onto an untested 1.15.x. Lift the hold once the
  mastracode-inprocess adapter moves to a `@mastra/core` that exports
  `./knowledge` (>= 1.78.0).

- Updated dependencies [89258dd]
  - @agentproto/session-presets@0.7.2
  - @agentproto/driver@0.4.2
  - @agentproto/tool@0.6.1
  - @agentproto/workflow-runtime@0.21.2

## 0.22.0

### Minor Changes

- 3fb2162: `harness` is the canonical name of the agent CLI a session runs, everywhere `adapter` was accepted. Additive and non-breaking: every old name still works and returns a dated warning ("`adapter` is deprecated and will be removed in the next major of @agentproto/runtime; use `harness`").

  - New MCP tools `harness_models` and `harness_install` (argument `harness`), twins of `adapter_models` / `adapter_install`, which now warn. `harness_list` returns its rows under `harnesses`, with `adapters` kept as a deprecated duplicate; `adapter_list` warns.
  - New HTTP routes `GET /harnesses` and `POST /harnesses/:slug/install`; `POST /sessions/agent` (and `/sessions/chat`) take `harness`; `GET /sessions/:id/export` and `GET /catalog/models` take `?harness=`. The `/adapters` routes and the `adapter` field keep working, with a warning.
  - `harness` is the documented field and `adapter` the deprecated alias on `agent_start` (the old inversion is fixed), `session_continue_fresh` / handoff, `app_run` (and AGENT.md `metadata.harness` first), `catalog_models`, `agent_export`, `user_preset_save`, `POST /user-presets`, `workflow_start` steps, `inbound_watcher_start`, judge gates (`judge.harness`), decision workflow `profileOptions.escalation.harness` and the egress-health probe. Resolution is `harness ?? adapter ?? preset.harness ?? preset.adapter`; a warning rides the tool result's `warnings` and, for spawns, `session:harness-warning`.
  - The session descriptor always carries `harness` when it carries `adapterSlug` (including rows persisted before the field existed, and summary/compact/tree projections); `adapterSlug` stays as a deprecated duplicate. Saved presets mirror `harness` and `adapter`.
  - Config: `defaults.harnesses.<slug>.*` and `daemon.harnessCacheRetentionDays` are read first, with the old `defaults.adapters.<slug>.*` / `daemon.adapterCacheRetentionDays` as a fallback (a field under `defaults.harnesses` wins) and a once-per-content warning. The daemon never rewrites your config file. `config_get` lists the new keys and flags the old ones with `deprecated: { replacedBy, message }`.
  - CLI: `--harness` on `cron add`, `preset add`, `auth provider set`, `sandbox egress-health`, `sessions export` / `story`, and `worktree-agent run`; `--adapter` keeps working and prints the deprecation on stderr. `auth provider set`, `install` and `mcp mount-default` now write under `defaults.harnesses`.
  - New exports: `harnessDefaultsFor`, `harnessDefaultsMap`, `adapterDeprecation`, `resolveHarnessAlias`, `ADAPTER_FIELD_DEPRECATION`, `HARNESS_ALIAS_REMOVAL` (and `harnessConfigDeprecations`, `harnessCacheRetentionDays` from `@agentproto/runtime/config`).

### Patch Changes

- Updated dependencies [a0ecdcb]
- Updated dependencies [57396eb]
  - @agentproto/driver@0.4.2
  - @agentproto/workflow-runtime@0.21.1

## 0.21.1

### Patch Changes

- 057c438: Fix `branch gc approve` refusing with `tip-moved` for stored verdicts whose name is a display label (`remote:feat/x`, `local:a, local:b`): the name is now resolved into branch names and every matching ref at the sha is reported.

## 0.21.0

### Minor Changes

- f12741f: Let an operator approve a guard-refused branch verdict without retyping it.

  - New `agentproto branch gc approve <sha|branch>... --by <name> [--note <text>] [--repo <dir>] [--dry-run] [--json]`. It copies the stored verdict for each tip and adds `operator: { by, note }`. It refuses, and records nothing, when no verdict is stored, the stored `gate.agree` is not true, no ref named in the verdict still points at its sha, or `--by` is the reviewer.
  - The approval goes through the new daemon route `POST /branches/gc/approve`. The route accepts only `Authorization: Bearer <per-boot token>` (no loopback bypass, no allowlisted Origin, no `?token=`) and refuses any request carrying a session identity (a session token or a caller-session claim). The CLI forwards `$AGENTPROTO_SESSION_ID`, so the command is refused from inside an agent session. The existing `branch_gc_verdict` session refusal is unchanged.
  - `@agentproto/worktree` exports `approveBranchVerdict`; `@agentproto/runtime` exports the `BranchGcOperatorApprover` port (`approveBranchGcVerdict` in `createGateway`).
  - The repo-maintenance `maintain` report prints one `agentproto branch gc approve <sha> --by <your name>` command per queued tip instead of a JSON template, and counts and lists the decision queue and the reviewed-reclaimed list once per tip sha, with the ref kinds on one line.

- 35a339d: branch gc: a deterministic `verified-pr` pass lets a reviewed branch past the line-coverage guard when a `superseded` verdict cites a PR (new optional `landedIn`, else `#N` in the gate) that the forge confirms merged into base, and every file with uncovered lines was touched by that PR, is a consumed `.changeset/*.md`, or is a path base deleted or moved after that PR merged. On by default; `requireOperatorBelowGuard` / `--require-operator-below-guard` turns it off. The outcome and restore log carry `guard: "verified-pr"` with the proof, refusals carry `verifiedPrRefusal`, and the maintain report lists auto-passed tips apart from the human decision queue. New `agentproto branch gc restore <restore-log>` (and the `branch_gc_restore` MCP tool) re-creates deleted refs from a restore log (commands rebuilt from validated fields, the log's repo must be the caller's), refuses to overwrite a ref at another sha, and drops the restored tips' operator approval so the next run re-judges them.
- 457da84: Remove agreed reviewed held worktrees via worktree_gc, keep the branch
- 6c86b8c: Show branch PR state and evidence in the maintain decision queue. `branch_gc` plan entries for unmerged local and remote refs now carry `headPr`, the forge's PR for the branch name (open, newest merged, newest closed-unmerged, or none) read from bulk PR lists, through the new optional `ForgeClient.listClosedUnmergedPullRequests`. The maintain report prints that PR state instead of `unknown`, gives every human decision queue row its stored verdict, PR state and the reviewer's reason, prints one batch `agentproto branch gc approve` command (a sha per line, flags last), and its Worktrees header says `mode: apply` when worktree_gc applied.
- 650fa3a: Let worktree gc reclaim integrated worktrees whose only changes carry no work (an emptied checkout, turbo's managed AGENTS.md block, or changes already on base), reported as `reclaimReason: "dirty-no-work"` with the sub-cases in `dirtyNoWork`. Anything unexplained keeps its previous class.
- 0bc7927: Bound worktree provisioning with a stall timeout (default 2 min without setup output) and a hard cap (default 30 min). A tripped bound kills the setup process tree and fails the session with the phase, elapsed time and last output lines. Configurable per spawn (`worktree.stallTimeoutMs` / `maxMs`), via `worktrees.provisionStallTimeoutMs` / `provisionMaxMs` or env. The setup hook output now streams into the starting session's output and provisioning start, phases and failure are logged to daemon.log.
- 9a31444: Make branch gc output something an operator can act on.

  - `summarizeBranchGcPlan` adds `summary.distinct`: branch counts keyed by name across ref kinds (a local branch and its remote twin count once), next to the per-kind ref counts. `agentproto branch gc` prints it.
  - The `branch_gc` MCP reply is compact by default: the summary, the plan metadata and one page of entries (name, kind, sha, class, status, reclaimReason / mergedPr / mergedPrMatch / holdReason / lineCoverage.pct / verdictGuard when set), 100 rows per page. An apply pages its outcomes by default (pass `section: "entries"` to page the plan entries instead) and keeps the restore log and `applySummary`. `cursor` pages the same run and the same filtered slice without re-running it, keeping the `section`/`classes`/`limit` it was created with. `fields`, `classes`, `section` and `limit` shape the page, and `full: true` returns today's whole result. Callers that read full plan entries must now pass `full: true`.
  - The repo-maintenance `maintain` workflow requests `full: true` on each branch_gc call, headlines "N branches (M refs)", lists the whole human decision queue (lowest line coverage first) with the `branch_gc_verdict` operator-approval call that clears an entry, and names where the full list is for every other capped list (`review` and `verdictRecords` are now in the run output).

### Patch Changes

- 8d3a80e: `branch gc --include-reviewed`: a second deterministic pass, `dep-bump`, reclaims a guard-refused tip with an agreeing `obsolete` or `superseded` verdict when every line it adds is in `pnpm-lock.yaml` or a `.changeset/*.md`, or is a `package.json` dependency spec (or `version`) that base already declares at an equal or higher semver lower bound. It is computed from git objects only. Any other line keeps the tip in the human queue, including a deleted line base still has, and `depBumpRefusal` names the first unexplained line (also shown on the maintain report's human decision queue rows). The pass is recorded as `guard: "dep-bump"` + `depBump` on the apply outcome and the restore log, and listed under "Auto-passed by dep-bump" in the maintain report. It is on by default, and `requireOperatorBelowGuard` turns it off together with verified-pr.
- 29a0599: `branch gc --include-reviewed`: a third deterministic pass, `history-covered`, runs when verified-pr and dep-bump both refuse. It reclaims a guard-refused tip with an agreeing `obsolete` or `superseded` verdict when every changed file is proven by the dep-bump per-file rules, or is a text file that deletes no line base still has and whose every uncovered added line was added to that same path (or the path base moved it to) by a commit in base's history. Lines from other paths never count. Each path's history is read once per plan, bounded at 50 files and 32 MiB of history per tip, and past the bound it refuses. The pass is recorded as `guard: "history-covered"` + `historyCovered` (files checked, lines matched, per file the oldest and newest base commit) on the plan entry, the apply outcome and the restore log; a refusal sets `historyRefusal`. The maintain report gains an "Auto-passed by history-covered" section and a "history refused" fragment on human queue rows. `requireOperatorBelowGuard` turns it off with the other two passes.
- 440acad: `branch gc restore`: entries of one restore log that map to the same target (with `--local-only`, a remote and a local entry of the same name) are resolved before anything runs, from content rather than log order, so a dry run reports exactly what the real run does. The same sha twice is restored once (the next is `already-present`); when one sha descends from the other, the descendant is restored and the ancestor gets the new `contained` result; diverged shas are both `refused-conflict`, naming each other, until `--sha` picks one. The CLI summary counts `contained`.
- 0d39c7f: `branch gc restore`: an ancestor entry is reported `contained` only when the descendant that shares its target actually lands (`restored`, `already-present`, or `would-restore` in a dry run). When the descendant is refused or fails, the ancestor is `refused-conflict` or `failed` with a message naming the descendant and its result, since nothing then holds its commits. The dry-run message now reads "would be restored to <target> instead".
- 7b7e06b: branch gc: the verified-pr pass now also explains an uncovered file the cited PR did not touch when the dep-bump per-file rules prove every line it changes (recorded as `why: "manifest-proven"`, shown by `maintain` as `N manifest-proven`), and the dep-bump rules prove a `packageManager` pin `<name>@<version>[+<hash>]` when base declares the same manager at the same or a newer version.
- e65057d: The repo-maintenance `maintain` workflow now re-reviews, once per tip, a tip whose stored verdict says superseded (triage and gate), agreed, cites no PR and sits under branch_gc's line-coverage guard, so the verified-pr pass can reclaim it once the reviewer cites the merged PR that landed the work (or the reviewer changes the verdict). Re-reviews come after every unreviewed tip under the same `maxReviews`, the report's Review section counts them, and `rereviewUncited: false` turns them off. The verdict store stamps `revision` on a record that replaces an earlier verdict for the same tip (so a re-review is never repeated), and branch_gc's plan entry verdict summary now carries `gateVerdict`, `citedPrs` (from `citedPrsOf`) and `revision`.
- Updated dependencies [0380c2b]
  - @agentproto/workflow-runtime@0.21.0

## 0.20.0

### Minor Changes

- ac14e7d: branch gc: a branch whose work landed through a merged PR is now `pr-merged` (reclaim) even when its tip is not that PR's exact head. Two new deterministic matches, both read from one `git log --stdin` over every merged PR head that is present locally: `ancestor` (the tip is an ancestor of a merged PR's head, the PR kept going after the branch stopped) and `patch` (every non-merge commit of the tip has a patch-equivalent commit, same `git patch-id --stable` and same author time and email, in some merged PR's history, so a rebased branch or one whose commits landed across stacked PRs matches). Entries carry `mergedPrMatch` (`head`, `ancestor` or `patch`) next to `mergedPr`. Before, these branches sat in the review class, where the line-coverage guard refused their agreeing verdicts. The plan still never fetches: a merged PR head missing from the object database offers no match.
- 467af3b: Reviewer-proposed changeset for PR #2323. The PR's own changeset covers the worktree/cli/runtime/apps changes; this file additionally bumps `agentproto-vscode` for the mirrored `skipped-stale` outcome and `reason` field in its worktree GC client types. All five packages are listed here in one frontmatter block so no changed package is missed.
- ac14e7d: branch gc: a branch whose work landed through a merged PR is now `pr-merged` (reclaim) even when its tip is not that PR's exact head. Two new deterministic matches read from one `git log --stdin` over every merged PR head present locally: `ancestor` (the tip is an ancestor of a merged PR's head) and `patch` (every non-merge commit of the tip has a patch-equivalent commit, same `git patch-id --stable` and same author time and email, in some merged PR's history, so a rebased branch or one whose commits landed across stacked PRs matches). Entries carry `mergedPrMatch` (`head`, `ancestor` or `patch`) next to `mergedPr`. The plan still never fetches: a merged PR head missing from the object database offers no match.
- a255a13: Make `worktree gc` and `worktree archive`/`rm` safe for unmerged commits. A detached HEAD is now reclaimed by `gc` only when its sha is proven in base (ancestor, squash, patch, or a merged PR's head) and is held otherwise; proven ones are reclaimed by default, so `maintain` handles them, and `--include-detached` stays accepted. `archive`/`rm` keep the branch unless it is proven merged into base (`--force` overrides), print the decision, and record it in `MANIFEST.json`. The `worktree --help` text for `archive` now states exactly what is preserved.
- 467af3b: Follow-ups on `worktree gc`/`status` and the `maintain` workflow:

  - `worktree gc --apply` (and the daemon's `worktree_gc` apply from a precomputed plan) re-checks each entry's branch, HEAD sha and index mtime right before touching it, and skips with `skipped-stale` if anything moved since the plan was made.
  - Liveness now consults the daemon's session registry (an alive session whose cwd is the worktree, or under it, blocks reclaim) and the newest mtime among modified/untracked files, not only the index; it degrades to mtime-only and says so when the daemon is unreachable.
  - `pnpm-lock.yaml` is noise only when the worktree's `package.json` files are unchanged versus HEAD; a changed manifest keeps the lockfile as real dirt. An explicit `--noise` override still wins outright.
  - `worktree ls --status` and the gc/maintain integration state gain `closed-unmerged(#N)` for a branch whose PR was closed without merge.
  - The `maintain` reviewer input carries each candidate's PR state (open/merged/closed-unmerged/none) and a `git cherry` summary against the compare base; the maintain report prints one reason line per verdict.
  - Forge resolution normalizes `github.com-<alias>` SSH host aliases to `github.com` for the owner/repo slug, resolves the `gh` token from a neutral cwd, and both `ls --status` and `gc` print once to stderr when PR status can't be fetched instead of staying silent.
  - `worktree gc` lists and classifies worktrees with bounded concurrency instead of serially, cutting a ~40-worktree sweep from the 50s+ range down substantially (see PR body for before/after numbers).

### Patch Changes

- Updated dependencies [66c9f6d]
- Updated dependencies [66c9f6d]
  - @agentproto/session-presets@0.7.1
  - @agentproto/workflow-runtime@0.20.3
  - @agentproto/driver@0.4.1
  - @agentproto/tool@0.6.1

## 0.19.1

### Patch Changes

- e1fa90e: Attach stored verdicts to checkpoint refs in branch gc
- 84ac51b: Move the typed session presets from `@agentproto/harness` to `@agentproto/session-presets`. This is step 1 of 2 for AIP-45: the presets moved to `@agentproto/session-presets`, and the name `@agentproto/harness` now carries the AIP-45 runner (see the aip-45 changeset). `@agentproto/worktree` now imports the new package. The sandbox providers only update a doc comment that names the package, so they take a patch bump to satisfy the changeset coverage gate.
- e1fa90e: Attach stored review verdicts to sandbox checkpoint refs in branch gc and let `includeReviewed` reclaim an agreeing checkpoint through the line-coverage guard.
- Updated dependencies [84ac51b]
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
  - @agentproto/session-presets@0.7.0
  - @agentproto/driver@0.4.0
  - @agentproto/tool@0.6.0
  - @agentproto/workflow-runtime@0.20.2

## 0.19.0

### Minor Changes

- d1e8263: Add session_transcript tool and cap turbo concurrency in worktrees
- d1e8263: Add the `session_transcript` MCP tool for reading a session's normalised conversation from the daemon's events transcript (with an optional tail `limit`), and add `resolveWorktreesTurboConcurrency` / `WORKTREES_TURBO_CONCURRENCY_ENV` so provisioned worktree setup hooks run turbo with a bounded concurrency.
- 60b0d56: Add `nonInteractiveEnv` and `NON_INTERACTIVE_ENV_DEFAULTS` exports. Make daemon-spawned worktree setup hooks non-interactive: `worktree.setup` and
  `depsCmd` now run with `CI=true` and
  `npm_config_confirm_modules_purge=false` (unless the caller already set
  them), and with stdin closed instead of a pipe. Fixes
  `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY` killing `agent_start`
  worktree provisioning.

### Patch Changes

- @agentproto/workflow-runtime@0.20.1

## 0.18.0

### Minor Changes

- ed1462e: Add operator approval to bypass branch_gc guard; make verdict writes safe
- ed1462e: Add an optional `operator` approval to branch verdicts: with `includeReviewed`, an operator block bypasses `branch_gc`'s deterministic line-coverage guard for the exact tip and the plan records who bypassed it. Also make verdict-store writes lossless under concurrency by serialising per-file writers in-process and committing each write with a unique temp file plus atomic rename.

### Patch Changes

- Updated dependencies [8b228b0]
- Updated dependencies [8b228b0]
  - @agentproto/workflow-runtime@0.20.0

## 0.17.0

### Minor Changes

- 57ae214: `branch gc` gains two safety mechanisms. Orphan refs whose tip IS a base remote's `refs/pull/<N>/head` are classified `forge-mirror` and reclaimed without running the ladder (the forge keeps those refs forever, so the local ref is never the only copy), and their restore log re-fetches the PR head instead of `update-ref`. Separately, `includeReviewed` now refuses an agreeing verdict deterministically: the tip carries `lineCoverage` (the share of its non-trivial added lines already present verbatim in base's version of the same path), and an approval below `minLineCoverage` (default 95, configurable via `agentproto branch gc --min-line-coverage PCT`, the `branch_gc` MCP tool, and the daemon HTTP surface) leaves the ref `review` with `verdictGuard` / `refused-guard` rather than reclaiming it. The repo-maintenance reviewer prompt and review-queue builder surface `lineCoverage` so reviewers account for the missing lines.
- 4c5f6e4: Sandbox checkpoint refs no longer accumulate forever. `agentproto sandbox checkpoint-gc` (dry run by default, `--apply` to delete) lists every remote `agentproto-checkpoint/*` ref with its work branch, PR state, and verdict: safe when the PR of `wt/<slug>` is merged or closed on the forge, when the snapshot's tree is already the remote work branch's or the base branch's tree, or (for a clean snapshot) when the parent's commits are merged, squash-merged or patch-merged into the base. A snapshot whose tree differs from its parent's counts as uncommitted work and can only be proven safe by the PR or tree tiers; anything else is kept. The daemon also runs the same classification best-effort at a sandboxed session's exit and deletes the session's own ref when it is superseded, logged, never failing the session.

### Patch Changes

- 4c5f6e4: Add `agentproto sandbox checkpoint-gc` plus the underlying `@agentproto/worktree` engine (`planSandboxCheckpointGc` / `applySandboxCheckpointGc` / `reclaimOneSandboxCheckpoint`) that reaps stale remote `agentproto-checkpoint/*` refs whose rescued work is provably elsewhere (PR merged/closed, snapshot tree already in the work or base branch, or a clean snapshot whose parent landed via merge/squash/patch). Dry run is the default; `--apply` re-plans fresh before each delete. A new best-effort `SandboxCheckpointReclaimer` port is wired into the daemon so a sandboxed session's own ref is deleted at exit when superseded, never failing the session.

## 0.16.0

### Minor Changes

- 629e42c: Present a gated sandbox daemon's auth on the runtime's own MCP connection.

  - `ConnectHarnessOptions`/`HarnessClient.connect` accept `headers`, passed to
    the Streamable HTTP transport's `requestInit`.
  - `connectDaemonAgentSessionHost` forwards them through.
  - `createSandboxAgentSessionHost` sends `BootedSandbox.authHeaders` (or
    `Authorization: Bearer <token>`) so providers whose daemon is gated at the
    box itself — InstaBox's per-box `--auth-token` behind a public, otherwise
    unauthenticated edge — authenticate instead of 401-ing and getting reaped.

- f2205fd: Add a recent-activity guard to `worktree gc`: a worktree whose own git index mtime is younger than `--active-minutes` (default 60, `0` disables) classifies `hold` with reason `recent-activity`, at plan time and again in apply's pre-removal re-check, so an actively-edited worktree is never reclaimed or salvaged. Plumbed end-to-end through the worktree engine (`PlanGcInput`/`ApplyGcOptions`), the runtime `worktree_gc` MCP tool and `POST /worktrees/gc` body, the `agentproto worktree gc --active-minutes` CLI flag, and the VS Code daemon client (`DaemonClient.gcWorktrees`). Apply outcomes and daemon plan/outcome views now carry the hold reason.
- 3a50c3d: fix(runtime): sandbox proxy interrupt auth (401) + no-output-stall during tool calls

  Les interrupts vers une session sandbox (E2B) échouaient tous en HTTP 401 :
  le proxy frappait la route brute `POST /sessions/:id/interrupt` du daemon de
  la box, qui exige un Bearer par-boot que l'hôte ne détient jamais — alors
  que le prompt passe par le endpoint MCP, lui accessible. Correction :
  `HarnessClient.interrupt` (`agent_interrupt`) + un `interrupt` sur le host
  daemon ; le `cancel()` du proxy l'emprunte — le même canal MCP que le prompt
  authentifie déjà. Le watchdog de stall ne se déclenche plus pendant un tool
  call en cours (phase `tool-call:*` / tool call actif) : un long `pnpm
install` n'est plus traité comme un stall.

- f2205fd: `worktree gc` now refuses to touch a recently-active worktree. A worktree whose own git index was written within the last 60 minutes (the worktree's private index — checkout/add/commit/status all rewrite it, so a young mtime means someone is working in there regardless of what any session registry knows) classifies `hold` with hold reason `recent-activity`, never `reclaim`/`salvage`, at plan time and again in apply's pre-removal re-check; the index mtime is always read before gc's own `git status` so the sweep can't report itself as activity. Plumbed end-to-end as `activeMinutes` (engine `PlanGcInput`/`ApplyGcOptions`, the `worktree_gc` MCP tool and `POST /worktrees/gc` body, `agentproto worktree gc --active-minutes <n>`, and the VS Code daemon client) with default 60; `0` disables the guard. Apply outcomes and the daemon's plan/outcome views now carry the hold reason, and a plan entry that became recently active between plan and apply aborts as `aborted-reclassified` to hold instead of acting on the stale plan.

### Patch Changes

- 1d09ab0: `branch gc`: a tip with no history in common with base NOR with the re-root anchor (e.g. a ref fetched from another repo, like `refs/remotes/<other>/main`) now classifies `unmerged`/`unrelated` instead of crashing the whole plan with `git diff --raw … '' <sha>` on the empty `merge-base(anchor, tip)`.
- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 1d09ab0: `branch gc`: a tip with no history in common with base NOR with the re-root anchor (e.g. a ref fetched from another repo, like `refs/remotes/<other>/main`) now classifies `unmerged`/`unrelated` instead of crashing the whole plan with `git diff --raw … '' <sha>` on the empty `merge-base(anchor, tip)`.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [629e42c]
- Updated dependencies [74f982c]
- Updated dependencies [3a50c3d]
- Updated dependencies [74f982c]
  - @agentproto/harness@0.6.0
  - @agentproto/driver@0.3.3
  - @agentproto/tool@0.5.2
  - @agentproto/workflow-runtime@0.19.1

## 0.15.2

### Patch Changes

- Updated dependencies [58c4eed]
- Updated dependencies [58c4eed]
  - @agentproto/harness@0.5.2

## 0.15.1

### Patch Changes

- Updated dependencies [189a0f8]
- Updated dependencies [c1e3dfd]
  - @agentproto/harness@0.5.1
  - @agentproto/workflow-runtime@0.19.0

## 0.15.0

### Minor Changes

- cedd329: Sandbox deliveries now delete the `agentproto-checkpoint/<branch>` remote branch once the work it rescued is safe (clean checkout, work branch pushed or nothing ahead): a session no longer leaves a stale checkpoint branch on the remote forever, and branch GC reclaims leftovers whose work branch is merged (`checkpoint-superseded`).

### Patch Changes

- Updated dependencies [fe3c879]
- Updated dependencies [ff572e6]
  - @agentproto/workflow-runtime@0.18.0

## 0.14.6

### Patch Changes

- Updated dependencies [dcf3f33]
  - @agentproto/workflow-runtime@0.17.2

## 0.14.5

### Patch Changes

- Updated dependencies [ab367ec]
  - @agentproto/tool@0.5.1
  - @agentproto/driver@0.3.2
  - @agentproto/workflow-runtime@0.17.1

## 0.14.4

### Patch Changes

- 5b021a8: `branch_gc` / `worktree_gc` daemon tools: smaller, truthful responses and a faster plan. `branch_gc_status` takes `classes`, `scopes`, `section`, `results`, `limit` and `cursor`, and `full: true` now returns one filtered page (default 100 rows, with `page.nextCursor`) instead of the whole 65k+ character result. An apply result carries a top-level `status` and an `applySummary` (deleted / skipped / failed per scope, plus the restore log path). A running job no longer announces a `resultPath` that does not exist yet. `terminal_sessions_list` called without `limit` is capped at 50 rows with `total` / `truncated` / `nextCursor`; `paginated()` gains a `defaultLimit` option for this. The branch gc ladder computes `git patch-id`s once per commit and reuses merge-bases instead of running `git cherry` per tip (about 2.5x faster on a 374-ref repo, identical classification).
- 6cf7140: Every shipped `worktree_gc` caller now gets the real result instead of a background jobId. Without `wait: true`, the tool falls back to a background job after its 25 s default `waitMs` and returns only `{ jobId, status: "running" }`. On a repo with dozens of worktrees:

  - The repo-maintenance `maintain` workflow counted "0 worktree(s) classified", and an `applyMerged: true` apply ran in the background, unreported, after the workflow had finished. Both of its `worktree_gc` steps now pass `wait: true`.
  - The `worktree-gc-notify` workflow reported no outcomes. Its `gc` step now passes `wait: true`.
  - A `worktree-gc` routine cron run recorded the bare jobId as success, so a failed apply never reached `on_failure`. The routine template now passes `wait: true`.
  - The ops panel's Worktrees card showed "0 reclaim … (no linked worktrees)". It now polls `worktree_gc_status` (added to the panel's tool allowlist) until the plan lands, and shows a failed job as an error.

  `branch_gc` already blocks by default and is unchanged.

- Updated dependencies [4a833e9]
- Updated dependencies [5b021a8]
- Updated dependencies [3e61035]
  - @agentproto/workflow-runtime@0.17.0
  - @agentproto/tool@0.5.0
  - @agentproto/driver@0.3.1

## 0.14.3

### Patch Changes

- Updated dependencies [2d4457e]
  - @agentproto/harness@0.5.0

## 0.14.2

### Patch Changes

- Updated dependencies [399fd2a]
  - @agentproto/harness@0.4.8

## 0.14.1

### Patch Changes

- Updated dependencies [a68d1d6]
- Updated dependencies [4243c75]
  - @agentproto/driver@0.3.0
  - @agentproto/workflow-runtime@0.16.0
  - @agentproto/tool@0.4.0

## 0.14.0

### Minor Changes

- 14e2494: Refactored branch_gc's background-job machinery into a shared `createBackgroundJobRegistry` (`background-jobs.ts`) and extended background mode + `*_status` polling to `worktree_gc` and `session_wrapup_plan`: new `worktree_gc_status` / `session_wrapup_status` tools, new optional `wait`/`waitMs` params on `worktree_gc` and `session_wrapup_plan`, and new `worktreeGcJobsDir`/`sessionWrapupJobsDir` runtime options (`@agentproto/runtime`).

  `removeWorktreeFast`'s cleanliness gate is now re-derived from git's real worktree-removal refusal rule (ignored files tolerated, untracked files refused even under `status.showUntrackedFiles=no`, locked worktrees refused), and trash deletion is serialized into a single detached deleter per pool: new exported `ensureTrashDeleter` / `WORKTREE_TRASH_PIDFILE`, new `spawnDeleter` options, and changed non-force removal-refusal semantics (`@agentproto/worktree`).

- 78cd278: feat(worktree): throttle heavy worktree provisioning through a daemon-wide FIFO queue. `depsCmd`, `cloneGlobs` and setup hooks now run at most `worktrees.provisionConcurrency` (default 2, `0` = unlimited, env `AGENTPROTO_WORKTREES_PROVISION_CONCURRENCY`) at a time, fair across callers, with optional per-repo caps and a `provisionLoadFactor` load guard. Killing a `starting` session drops its queued provisioning or terminates a running install's whole process tree and removes the half-made worktree. Sessions report `provisioning: { state, position, phase, startedAt }` in `agent_sessions_list`, `session_list` and `agentproto sessions`, and the event bus emits `session:provisioning` events.

### Patch Changes

- 88f2836: Weekly minor/patch dependency bumps across workspaces (@modelcontextprotocol/sdk 1.30.0 → 1.30.1, @anthropic-ai/claude-agent-sdk 0.3.282 → 0.3.283, turbo 2.10.12 → 2.11.5, @tauri-apps/* 2.12, @tanstack/react-query 5.104, e2b 2.51, @earendil-works/pi-tui 0.87, tsx 4.23.15, @types/vscode 1.138).
- 2b36ea0: Fix a race in the fast-remove background deleter that could leave a stale `.trash/.deleting` pid file behind. The parent used to write the pid file after spawning the deleter, so a fast deleter could drain the trash and run its EXIT trap first, leaving a permanent stale file (a stale pid could then wrongly suppress spawning a deleter after PID reuse). The deleter now writes its own pid after installing its trap, and the parent only writes a placeholder before the spawn.
- Updated dependencies [88f2836]
- Updated dependencies [036c9df]
  - @agentproto/harness@0.4.7
  - @agentproto/workflow-runtime@0.15.0
  - @agentproto/driver@0.2.5
  - @agentproto/tool@0.3.2

## 0.13.0

### Minor Changes

- 9a9a3e7: `worktree.provision` gains `cloneGlobs`: glob patterns of gitignored dirs/files (e.g. `node_modules`) cloned into the worktree before `depsCmd`, copy-on-write where the filesystem supports it (macOS `cp -Rc`, Linux `cp --reflink=auto`), falling back to a plain copy, never a symlink. New file `<repoRoot>/.agentproto/worktree.json`: a local, gitignored, host-owned config a machine can use to declare its own `depsCmd`/`linkPaths`/`copyGlobs`/`cloneGlobs`/`writeFiles` defaults (with a `{slug}` placeholder in `writeFiles`), read straight off disk rather than committed. Precedence: explicit tool input > local `worktree.json` > committed `agentproto.json`. Both `worktree.provision` and the daemon's `agent_start({worktree})` spawn path pick up the new local config automatically.

### Patch Changes

- 904f3d4: Test-only fix: disable git auto-maintenance in worktree test fixtures via a vitest setup file (GIT_CONFIG_* env overrides) plus per-repo `maintenance.auto=false` for bare origins, since `receive-pack` strips the pusher's GIT_CONFIG_* env. Prevents flaky `ENOTEMPTY` cleanup failures from `git maintenance run --auto` holding locks during afterEach teardown.

## 0.12.0

### Minor Changes

- 83ffc2d: Fast worktree removal (rename to same-volume `.trash` + prune + detached background delete) wired into cleanup-worktree and gc, plus `agentproto maintain --all` with repeatable `--repo` to maintain every repo owning worktrees under the worktrees root.

### Patch Changes

- 4ecd91b: Fix a CI-only flaky test in `lifecycle.test.ts`: generated hook scripts used `process.exit()` right after many `console.log()` calls, which can truncate stdout on a piped (non-TTY) stream before the writes flush. Switched to `process.exitCode = …` so pending output drains before exit. Test-only; no runtime behavior change.

## 0.11.0

### Minor Changes

- 8277109: Combine stdout+stderr in HookError, add setup-hook log persistence and bounded retry
- c1899d7: gc: add a narrow "plans-only" salvage rule so no-commit worktrees whose only dirt is untracked `.plans/` files archive via `--salvage-dirty` instead of holding forever; widen the default noise allowlist to lockfile and launch-config churn; hold merged+dirty worktrees with a live session in `classify`; expose the new optional `onlyUnder` field on the dirty `TreeState` variant.

### Patch Changes

- Updated dependencies [8518b3f]
  - @agentproto/workflow-runtime@0.14.0

## 0.10.0

### Minor Changes

- 7f50ff6: Branch gc prunes stale remote-tracking refs (`git fetch --prune`) before classifying and reports it as `plan.fetched`; its delete pushes skip git hooks (`--no-verify`) and a refused batch is retried as a batch before falling back to one push per ref. The `maintain` workflow now applies worktree gc before branch gc.

### Patch Changes

- 1f03bf3: `branch_gc` can run in the background (`wait: false`, or `waitMs` to block at most that long) and be polled with the new `branch_gc_status` tool, so a multi-minute plan no longer times out an MCP call. Branch gc also answers "contained in a remote ref" and "merged into base" from one `git rev-list` each instead of one git call per ref (109 s → ~78 s on a 900-ref repo).
- Updated dependencies [b0eeee7]
- Updated dependencies [8a29038]
- Updated dependencies [b9f9bb6]
  - @agentproto/workflow-runtime@0.13.1

## 0.9.0

### Minor Changes

- eaa50f8: Add `branch_gc`, the sibling of `worktree_gc` for refs. It classifies local branches, the base remote's branches and orphan tracking refs (from removed remotes) as `reclaim` (provably in base: merged, squash-merged, patch-merged or content-merged), `review` or `hold` (protected, worktree plus its remote twin, open PR, PR check unavailable, too young). It's a dry run unless you pass `apply` with explicit `scopes`. Each ref is re-classified right before it's deleted, and every apply writes a restore log. `branch_gc_verdict` stores reviewer verdicts by tip sha, so `includeReviewed` can reclaim a ref once a gate has agreed. New CLI commands: `agentproto branch gc` and `agentproto branch review-queue`; new HTTP routes: `POST /branches/gc[/verdict]`. `worktree_gc` also changes: a noise allowlist (`noisePaths`, default `.opencode/package-lock.json`), status reads that take no optional locks, and clean idle worktrees whose branch content is squash/patch/content-merged now reclaim.
- b61405e: Worktree status now carries base divergence (`dirty`/change counts, ahead/behind vs the default branch), PR web URLs built from a GitHub `origin` (including ssh host aliases), a per-session `worktree_status { sessionId }` / `GET /worktrees?sessionId=` narrow read, and new session descriptor fields `mainRepoPath` and `commandSandbox`. Adds `computeBaseDivergence`/`BaseDivergence` and `githubPrUrlBuilder` exports; `listWorktreeStatuses` accepts a `paths` filter.
- 219e8cf: Additive engine features for tolerant fan-outs and cleanup: a spawn circuit breaker for `map`/`pipeline` with `onError: "collect"` (`maxConsecutiveSpawnFailures`, `AgentSpawnError`, `skipped` outcomes, `onStepFailed` hook), workflow-level `finally` cleanup steps, per-step agent `cwd` resolution against the run cwd, the `branch_gc_review_worktree` tool (disposable detached review worktrees), and parallelized/memoized `merge-base` sweeps in branch gc. The maintain workflow caps reviews per run (`maxReviews`, default 40) and runs every reviewer in its own detached worktree.
- 8dc445b: branch_gc: reclaim merged-PR-head tips without review; review queue groups by branch name

### Patch Changes

- bdb5830: repo-maintenance: missing-verdict retry ladder (same-session nudge + large-model retry) via the new read-only `branch_gc_verdict_get` tool (`BranchGcVerdictReader` port); fixed the maintain report's worktree classification counts; `tool_search` option for the claude-code adapter, auto-disabled for allowlisted agent steps; `{{index}}` support in agent-step `sessionRef` for fan-out session reuse; step session descriptors now echo the pinned model/effort.
- Updated dependencies [c3314bd]
- Updated dependencies [cd00daa]
- Updated dependencies [7c059bc]
- Updated dependencies [582b79c]
- Updated dependencies [579227e]
- Updated dependencies [6c68009]
- Updated dependencies [1e871ec]
- Updated dependencies [5a466d6]
- Updated dependencies [9a5d311]
- Updated dependencies [bdb5830]
- Updated dependencies [219e8cf]
- Updated dependencies [502f4c9]
  - @agentproto/workflow-runtime@0.13.0
  - @agentproto/driver@0.2.4

## 0.8.1

### Patch Changes

- Updated dependencies [41b8b76]
- Updated dependencies [854db1f]
  - @agentproto/workflow-runtime@0.12.0

## 0.8.0

### Minor Changes

- 6fb4a28: Add declarative `worktree.depsCmd` and `worktree.linkPaths` to `agentproto.json`, used as fallbacks by `worktree.provision` when the corresponding tool inputs are omitted. Explicit tool inputs still win, and the `runSetup` gate now also covers the declarative `depsCmd`/`linkPaths` lifecycle.

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/driver@0.2.3
  - @agentproto/harness@0.4.6
  - @agentproto/tool@0.3.1
  - @agentproto/workflow-runtime@0.11.1

## 0.7.0

### Minor Changes

- e759d6d: Classify a prunable worktree without crashing the gc plan

## 0.6.2

### Patch Changes

- Updated dependencies [c809f12]
  - @agentproto/workflow-runtime@0.11.0

## 0.6.1

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
- Updated dependencies [20ef731]
  - @agentproto/driver@0.2.2
  - @agentproto/harness@0.4.5
  - @agentproto/tool@0.3.0
  - @agentproto/workflow-runtime@0.10.1

## 0.6.0

### Minor Changes

- 80c837e: Add `writeFiles` parameter to `worktree.provision` for generating worktree-specific configuration before `depsCmd` runs. Supports `create` mode (never-clobber) and `append` mode (with automatic `skip-worktree` marking to prevent accidental commits).

### Patch Changes

- Updated dependencies [c4bff00]
- Updated dependencies [f9e21fd]
- Updated dependencies [c4ebbd3]
- Updated dependencies [a48dc03]
- Updated dependencies [1cd0220]
- Updated dependencies [ece3cae]
- Updated dependencies [e7e9261]
- Updated dependencies [a04bd29]
- Updated dependencies [fe9a374]
  - @agentproto/workflow-runtime@0.10.0
  - @agentproto/driver@0.2.1
  - @agentproto/harness@0.4.4
  - @agentproto/tool@0.2.2

## 0.5.5

### Patch Changes

- 2fc4c69: Sandboxed sessions now report their spend, and PR footers pick it up.
  - `HarnessClient.usage(sessionId)` (`session_usage`) and an optional `usage` on
    `DaemonAgentSessionHost`. The runtime's sandbox spawn wires it as the session's
    `readUsage` hook, so a box's cost/tokens/model reach the HOST descriptor at
    every turn-end — the proxy's text stream never carried them, which is why the
    CI review footer showed no amount and no model for e2b-sandboxed `claude-sdk`
    reviews.
  - `readUsage` may now return `model`; a descriptor spawned without one adopts it.
  - PR-body footer cost refresh: a PR opened through the daemon is stamped the
    instant `gh pr create` returns — mid-turn, before a claude-code/claude-sdk
    session has reported any cost. The provenance reconciler now re-renders each
    recorded PR's footer once the session knows its spend (`replaceProvenanceFooter`,
    `stampFooterOnPr({ refresh: true })`), exactly once per PR.

- Updated dependencies [11b5564]
- Updated dependencies [2fc4c69]
  - @agentproto/workflow-runtime@0.9.0
  - @agentproto/harness@0.4.4

## 0.5.4

### Patch Changes

- f0c51a7: Weekly dependency bump: update 9 minor/patch dependencies to latest versions.
  - @anthropic-ai/claude-agent-sdk 0.3.241 → 0.3.251
  - @ast-grep/napi 0.45.2 → 0.45.3
  - @earendil-works/pi-tui 0.84.2 → 0.84.4
  - @tanstack/react-query 5.102.2 → 5.102.8
  - @testing-library/react 16.3.2 → 16.3.3
  - e2b 2.45.0 → 2.46.1
  - tsx 4.23.12 → 4.23.13
  - turbo 2.10.11 → 2.10.12
  - zod 4.4.3 → 4.5.4

  No code changes; pnpm-lock.yaml updated to reflect new dependency versions.

- Updated dependencies [f0c51a7]
  - @agentproto/driver@0.2.1
  - @agentproto/harness@0.4.3
  - @agentproto/tool@0.2.2
  - @agentproto/workflow-runtime@0.8.1

## 0.5.3

### Patch Changes

- 6372c19: Implement exit-time auto-reclaim for policy-provisioned (implicit) worktrees. When a session spawned under the `"always"` isolation policy without an explicit `worktree` request exits cleanly (merged/fresh, no uncommitted work), its worktree is automatically reclaimed using the same safety-layered classify→re-verify→remove pipeline as `worktree gc`. Caller-explicit worktrees (today's manual-cleanup behavior) are never auto-reclaimed. The feature is fire-and-forget, best-effort only, and never interrupts session teardown.
- 8a3d53d: Fix two critical bugs in `monitorSessionWait`:
  1. **Stale fast-path**: The synchronous already-in-target-state check for `turn-end` now requires `opts.since !== undefined` to fire. Without a cursor anchor, there is no way to distinguish "the turn this wait is waiting for already finished" from "some turn finished hours ago". Fresh `agentproto sessions wait` CLI processes (which have no persisted cursor) now correctly fall through to the real bus-subscribe long-poll instead of instantly succeeding against stale history.
  2. **Dropped empty/reason fields**: `SessionTurnEndEvent.empty` (zero assistant output, zero tool calls) and `.reason` (e.g. `"error"`) are now propagated through all three branches of the wait monitor (ring-replay, sync fast-path, bus long-poll) so callers can distinguish productive turns from silent no-ops (bad auth/model config) or adapter-reported errors. CLI exit code 4 is added for these cases.

  Includes a new `currentEventsCursor()` method to capture race-free cursors for prompt+wait patterns that cannot otherwise subscribe before a turn completes.

- c5016ed: Fix critical production incident (2026-08-22) where running daemon sessions' own working directories were incorrectly deleted by worktree GC. Root cause: `computeLiveness` was defaulting to the frozen legacy sessions file instead of reading per-workspace bucket files (AIP-46). Also adds `protectedPaths` mechanism as belt-and-suspenders protection, wiring the daemon's live in-memory session registry to prevent TOCTOU races between plan and apply.
- Updated dependencies [8a3d53d]
- Updated dependencies [b1a8b7e]
  - @agentproto/harness@0.4.2
  - @agentproto/workflow-runtime@0.8.0

## 0.5.2

### Patch Changes

- 5f5b1bc: Use the active GitHub CLI credential when probing forge availability so a stale secondary account no longer makes worktree status and cleanup appear offline.

## 0.5.1

### Patch Changes

- 4b6bbe6: Documentation sync: update version to 0.11.1-alpha and document new spawn policies (dedupe/attach), judge gate structured verdicts, implicit session deduplication, and worktree async provisioning.
- Updated dependencies [087f0ea]
- Updated dependencies [5e75a57]
- Updated dependencies [2962637]
  - @agentproto/workflow-runtime@0.7.0

## 0.5.0

### Minor Changes

- 8228d88: Add dep-bump reclaim exemption for worktree GC: safely promote clean, unpushed worktrees from `hold` to `reclaim` when all commits are mechanical dependency bumps (subject and cumulative diff validation). Addresses storage bloat from recurring automated dependency-bump worktrees piling up as permanent holds. Includes comprehensive test coverage and applies re-validation at apply time (layer 2).
- fd3e287: **WP-E (spawn-dedupe-default)**: Add implicit idempotency key derivation to prevent accidental spawn duplicates without requiring explicit opt-in. When a spawn carries a `label` and no `idempotencyKey`, the daemon derives an implicit key from the label plus a hash of the initial prompt. Same-adapter/cwd/key spawns within ~2 minutes are deduped (shorter window than explicit keys to reduce false collisions). Label-gated derivation preserves the fan-out safety pattern where unlabelled parallel spawns must remain distinct. New config field `spawn.dedupe` ("always" default / "on-request") controls policy; per-call `dedupe: false` escape hatch.

  **WP-F (worktree async provisioning)**: Enable fast-return session registration with background worktree provisioning, and share a single turbo build cache across all provisioned worktrees. `worktree: { async: true }` opts in: returns immediately with status "starting", provisioning + driver spawn continue in background. New registry methods `spawnAgentPending` / `settlePendingAgent` manage placeholder lifecycle. New `resolveWorktreesTurboCacheDir()` export provides shared cache path to setup hooks, eliminating cold builds on every worktree provision.

### Patch Changes

- c1399f3: Weekly dependency update: bump @modelcontextprotocol/sdk, @mastra/core and ecosystem packages, turbo, tsx, and React types to latest patch/minor versions within semver constraints.
- Updated dependencies [c1399f3]
  - @agentproto/harness@0.4.1

## 0.4.3

### Patch Changes

- 7192faf: Enrich `SessionRef` with optional `adapterSlug`, `model`, `authMode`, `costUsd`, `tokensIn`, and `tokensOut` echoes from `SessionDescriptor`. These fields are ignored by GC logic and are surfaced in local PR provenance footers.
- 41cd652: Ship opt-in AIP-41 routine for scheduled worktree garbage collection. The `worktree-gc` routine wraps the existing `worktree_gc` engine and packages it as a reference template for users to adopt on a daily cron schedule. Routine ships disabled by default; activate in a workspace by copying to `.routines/` and setting `enabled: true`.
- 7465b6c: Harden git-spawn PATH and worktree-cwd anchoring to fix two runtime bugs surfaced by worktree-gc daemon cron. Narrow inherited PATH (frozen at daemon install time) is merged with standard system bin dirs to prevent spawned tools like git from ENOENT-ing. Worktree-specific git spawns are anchored to stable repoRoot instead of per-worktree paths to prevent TOCTOU race conditions where concurrent gc reaps cause misleading "spawn git ENOENT" errors.
- 4d200a9: Implement AIP-41 routine runtime bridge: tight schema for `target` union (tool/agent/workflow/action), `RoutineRegistrar` that reads `.routines/*/ROUTINE.md` and registers cron jobs, `dispatchTool` gateway for in-process MCP tool calls, HTTP `/routine-defs/:id/trigger` and MCP `routine_trigger` tool (mirrors `cron_run`). New `TargetAgent` sugar kind for agent spawning (ahead of upstream draft). Comprehensive unit + integration tests proving all three target kinds fire through real dispatch mechanism.
- 23fa73e: Wire daemon tool-step registry into compileWorkflow; dogfood worktree-gc→notify
- Updated dependencies [bd79483]
- Updated dependencies [831d4f5]
- Updated dependencies [23fa73e]
  - @agentproto/harness@0.4.0
  - @agentproto/driver@0.2.0
  - @agentproto/workflow-runtime@0.6.0

## 0.4.2

### Patch Changes

- Updated dependencies [57d1499]
- Updated dependencies [3d403d7]
  - @agentproto/workflow-runtime@0.5.0
  - @agentproto/harness@0.3.0

## 0.4.1

### Patch Changes

- a116fd6: Replace literal NUL bytes in memoKey with \\u0000 escape to restore UTF-8 text

## 0.4.0

### Minor Changes

- 98bbebf: Partition session state per workspace (AIP-46 §State partitioning)

## 0.3.0

### Minor Changes

- 5ae8c13: Add agentproto.json lifecycle: setup/teardown hooks, supervised services, localhost reverse proxy, and worktree CLI verb
- 2bed7e6: Add worktree status engine (tree/integration/liveness axes, squash-proof reconciliation, ForgeClient, provenance join, ls --status)
- 3e99abf: Split worktree.cleanup --force into discardUntracked/discardModified flags; add rm/archive CLI verbs and salvage writer
- a63b4bc: Add worktree new verb, worktrees.root config, and provision provenance marker
- 47d3251: Add `worktree gc` command: plan/apply/salvage cleanup sweep over linked worktrees

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- 4f62f46: Fix worktree archive ENOENT by resolving the main repo root via --git-common-dir
- a32bb69: Bump test timeouts on subprocess/IO-heavy tests that flake under parallel load
- 0839e5f: Fix gc salvaging dirty fresh worktrees; add recent-write hold window
- Updated dependencies [7b53b8c]
- Updated dependencies [e0fbccc]
  - @agentproto/driver@0.1.3
  - @agentproto/harness@0.2.1
  - @agentproto/tool@0.2.1
  - @agentproto/workflow-runtime@0.4.0

## 0.2.0

### Minor Changes

- 7aaf24a: Add AgentStep.cwd selector and new worktree provision/gate/cleanup tools
- 435dfbf: Add worktree-agent CLI and move worktreeAgentWorkflow into @agentproto/worktree
- 126f7c6: Add createSandboxAgentSessionHost, e2b SandboxProvider, and re-export daemon host from worktree
- 4733077: Add linkPaths to worktree.provision and --link CLI flag to symlink gitignored deps
- e029a35: Wire agent_start.sandbox: boot box + proxy session via SandboxAgentSessionProxy

### Patch Changes

- 4a1ea0f: Add explicit Bindings type annotations in worktree workflow
- a6dce67: Fix expandGlob stack overflow on large repos by skipping node_modules and avoiding spread-push
- 5988bf4: Fix waitForSettled to poll past daemon timeouts via timedOut flag
- Updated dependencies [f8ebe41]
- Updated dependencies [7aaf24a]
- Updated dependencies [2154ed5]
- Updated dependencies [5988bf4]
- Updated dependencies [e029a35]
  - @agentproto/workflow-runtime@0.3.0
  - @agentproto/harness@0.2.0
