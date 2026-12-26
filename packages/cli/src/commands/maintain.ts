/**
 * `agentproto maintain [--repo <dir>]... [--all] [--apply-merged] [--apply-reviewed] [--require-operator-below-guard] [--resolve-leftovers] [--max-draft-prs <n>] [--review-preset <name>] [--review-model-small <id>] [--review-model-large <id>] [--review-profile <name>] [--max-reviews <n>] [--worktrees-root <dir>]... [--wait] [--json]`
 *
 * Convenience shortcut over `agentproto workflow run-file` for the built-in
 * `repo-maintenance` app's `maintain` workflow (`@agentproto/apps`'s
 * `repo-maintenance/.agentproto/workflows/maintain/WORKFLOW.md`): plan
 * worktree_gc + branch_gc, fan a reviewer agent out over every unmerged
 * branch candidate, verify every candidate got a verdict, optionally apply
 * (reclaim-class only) when `--apply-merged` is set, and report. Needs a
 * running daemon — the workflow's `review` step spawns real agent sessions.
 *
 * `--all` widens the single-repo run to every repo that owns a worktree
 * under the worktrees root (`maintain-discovery.ts`): `maintain` handles
 * one repo per run, so nothing ever cleaned the other buckets — worktrees
 * of six different repos were piling up under one root with only one of
 * them ever maintained. Runs are sequential, one full workflow per repo,
 * `--apply-merged` applying to every one of them; `--wait` prints each
 * repo's report under a `# <repo>` header and the command exits 1 if any
 * run failed.
 *
 * Resolves the bundled WORKFLOW.md via `@agentproto/apps`'s own package
 * resolution (not a monorepo-relative path) so this works the same whether
 * `agentproto` is running from this checkout or a published npm install.
 */
import { parseArgs } from "node:util"
import { createRequire } from "node:module"
import { basename, dirname, join, resolve } from "node:path"
import { mcpToolCall, withDaemon } from "./workflow.js"
import { repoRootOf } from "./worktree.js"
import { resolveWorktreesRoot } from "./worktree.js"
import { discoverWorktreeOwningRepos, resolveAllRepos } from "./maintain-discovery.js"
import { loadConfig } from "@agentproto/runtime/config"
import type { AgentprotoConfig } from "@agentproto/runtime/config"
import {
	maintainWorkflowInput,
	readMaintainConfig,
	resolveMaintainRepos,
	type MaintainRunOptions,
} from "@agentproto/runtime/maintain-repos"
import { httpGetJson, type DaemonEndpoint } from "./_daemon-helpers.js"
import {
	APP_INSTALL_WORKTREE_REPOINT_REFUSED,
	DEFAULT_MAINTAIN_CONCURRENCY,
	MAINTAIN_CONCURRENCY_GROUP,
	MODEL_ROLE_PRESET_NAMES,
	loadWorkspaceModelRoles,
	previewPresetShadowed,
	reviewModelWorkflowInputs,
	type MaintainReviewModels,
} from "@agentproto/runtime"

const USAGE = `agentproto maintain — plan/review (and optionally apply) branch + worktree gc for a repo

Usage:
  agentproto maintain [--repo <dir>]... [--all] [--apply-merged] [--apply-reviewed] [--require-operator-below-guard] [--resolve-leftovers] [--max-draft-prs <n>] [--review-preset <name>] [--review-model-small <id>] [--review-model-large <id>] [--review-profile <name>] [--max-reviews <n>] [--worktrees-root <dir>]... [--wait] [--json]
  agentproto maintain --help

  --repo <dir>     Any dir inside the repo. Repeatable. Default: cwd's git
                   toplevel.
  --all            Run the workflow once per repo: every registered workspace
                   that is a repo root (agentproto workspace add; unless
                   config maintain.workspaces is false), every main repo that
                   owns a worktree under the worktrees root (unless config
                   maintain.discover is false), plus config maintain.repos,
                   minus config maintain.exclude, plus any --repo dirs.
                   The resolved list is printed first; --apply-merged
                   applies to every repo. Exit 1 if any repo's run failed.
  --apply-merged   After review, apply branch_gc (reclaim-class only by
                   default) and worktree_gc. Default: dry run (plan + review
                   only, nothing is deleted).
  --apply-reviewed With --apply-merged, also reclaim review-class branches
                   whose stored verdict agreed (includeReviewed true).
                   branch_gc refuses approvals below its line-coverage guard
                   (default 95%) and reports them, unless its verified-pr
                   pass proves them (a cited PR merged into base explains
                   every uncovered file) or its dep-bump pass does (every
                   added line is a lockfile, changeset or dependency spec
                   base already has at least as new) or its history-covered
                   pass does (every missing line was once added to the same
                   path on base). Ignored without --apply-merged.
  --require-operator-below-guard
                   Turn the verified-pr, dep-bump and history-covered passes off: below the
                   guard only an operator approval reclaims.
  --review-preset <name>
                   Reviewer model set for this run: ${MODEL_ROLE_PRESET_NAMES.join(", ")}.
                   Default: the daemon's modelRolePreset (switch it with
                   \`agentproto config set modelRolePreset <name>\`), else
                   Sonnet/Opus. \`model_roles\` lists what each one uses.
                   A repo's agentproto.json \`models\` (or the daemon
                   config \`models\`) pinning a role wins over a preset: the
                   command prints each masked role, and so does the report.
  --review-model-small <id>
  --review-model-large <id>
                   Reviewer model for the small-residual / large-residual
                   (and retry) reviewer this run. Highest precedence: wins
                   over a repo's agentproto.json \`models\` pin, the daemon
                   config \`models\` and --review-preset.
  --review-profile <name>
                   Named auth profile the reviewers given by
                   --review-model-small/--review-model-large bill.
  --resolve-leftovers
                   With --apply-merged, settle what stopped sessions left,
                   once quiet for 1 to 48 h depending on how the last
                   session ended: commit uncommitted changes locally, open a draft
                   PR for reviewed work worth keeping (never pushes unpushed
                   work to a public repo), then remove its worktree. What is
                   doubtful stays untouched, listed in the report.
  --max-draft-prs <n>
                   With --resolve-leftovers, most draft PRs per repo (default 5,
                   0 opens none).
  --max-reviews <n> Most unmerged branches to send to a reviewer this run
                   (newest tip first). Default: the workflow's own (40).
                   Branches with a stored verdict are never re-reviewed, so
                   repeated runs walk the backlog.
  --worktrees-root <dir>
                   With --all: also scan this dir for worktrees (repeatable), in
                   addition to the configured worktrees root. A dir may hold
                   worktrees directly (\`<dir>/<slug>\`) or in buckets
                   (\`<dir>/<repo>/<slug>\`).
  Concurrency: at most config \`maintain.concurrency\` (default ${DEFAULT_MAINTAIN_CONCURRENCY})
  maintain runs execute at once across every caller (this command,
  \`maintain_run\`); the others are created \`queued\` and start as those end.
  --wait           Block until each run ends, then print its markdown report
                   (exit 0 when all done, 1 when any failed/was cancelled).
  --json           Print the raw workflow_run_file reply (with --wait: the
                   finished run records, one per repo).

To have a repo maintained: \`agentproto workspace add <path>\`; to take it
out: config \`maintain.exclude\`.
Config (~/.agentproto/config.json, section \`maintain\`): \`workspaces\`,
\`discover\`, \`repos\`, \`exclude\` shape the --all list; \`maxReviews\`, \`reviewPreset\`
and \`notify\` are the run defaults when the flags are absent (flags win);
\`concurrency\` caps the runs executing at once.

Runs the built-in repo-maintenance app's \`maintain\` workflow via the
daemon's workflow_run_file — needs a running daemon (\`agentproto serve\`),
since the review step spawns real agent sessions. Poll a run with
\`agentproto workflow status <runId>\`, or pass --wait. The report is kept
on the run record (\`output.report\`) after the run ends.

Examples:
  agentproto maintain --repo ~/code/my-app
  agentproto maintain --repo ~/code/my-app --apply-merged
  agentproto maintain --repo ~/code/my-app --apply-merged --apply-reviewed
  agentproto maintain --all --apply-merged
  agentproto maintain --review-preset go-free --wait
  agentproto maintain --all --review-model-small claude-sonnet-5-5 --review-model-large claude-sonnet-5-5
  agentproto maintain --max-reviews 10 --wait
  agentproto maintain --wait
`

/** Resolve the bundled repo-maintenance app's dir + its maintain WORKFLOW.md
 *  through @agentproto/apps's own package resolution — works whether this
 *  CLI runs from the monorepo or a published npm install, as long as
 *  @agentproto/apps ships alongside it. */
function resolveRepoMaintenanceApp(): { appDir: string; workflowPath: string } {
	const require = createRequire(import.meta.url)
	const appsPackageJson = require.resolve("@agentproto/apps/package.json")
	const appDir = join(dirname(appsPackageJson), "repo-maintenance")
	return { appDir, workflowPath: join(appDir, ".agentproto", "workflows", "maintain", "WORKFLOW.md") }
}

/** The daemon refused `app_install {dir}` because it would re-point an app
 *  installed from a live dir into a linked git worktree. */
export function isWorktreeRepointRefusal(err: unknown): boolean {
	return err instanceof Error && err.message.includes(APP_INSTALL_WORKTREE_REPOINT_REFUSED)
}

/** The daemon does not know the tool: it is older than this CLI. */
export function isUnknownToolError(err: unknown, tool: string): boolean {
	// The SDK answers `Tool <name> not found` for a tool it does not know. A tool's own errors start with `<name>:`.
	return err instanceof Error && err.message.includes(`Tool ${tool} not found`)
}

/**
 * Put a bundled app on the daemon without taking over one the user installed
 * from their own folder: `app_provision {dir}`. A kept app is not an error: one
 * line says what is installed and how to switch, and the command goes on.
 * A daemon that does not know `app_provision` gets `app_install {dir}`, with the
 * refusal to re-point into a worktree handled as before.
 * Returns true when the command can go on with the installed app.
 */
export async function provisionBundledApp(
	endpoint: DaemonEndpoint,
	opts: { command: string; label: string; dir: string },
): Promise<boolean> {
	const say = (text: string): void => {
		process.stderr.write(`agentproto ${opts.command}: ${text}\n`)
	}
	try {
		const result = (await mcpToolCall(endpoint, "app_provision", { dir: opts.dir })) as {
			appId?: string
			action?: string
			message?: string
			installedVersion?: string
			offeredVersion?: string
			reason?: string
			refusal?: { reason?: string }
			installedDir?: string
		} | null
		if (result?.action === "refused") {
			say(`the ${opts.label} app was not installed: ${result.refusal?.reason ?? result.message ?? "refused"}`)
			return false
		}
		if (result?.action === "kept") {
			if (result.reason === "installed-by-hand" && result.installedDir !== undefined && result.appId !== undefined) {
				const installed = result.installedVersion !== undefined ? ` ${result.installedVersion}` : ""
				const shipped = result.offeredVersion !== undefined ? ` (this command ships ${result.offeredVersion})` : ""
				say(`kept the installed ${result.appId}${installed} from ${result.installedDir}${shipped}. To switch: agentproto app install ${result.appId}.`)
			} else {
				say(result.message ?? `kept the installed ${opts.label} app.`)
			}
		}
		return true
	} catch (err) {
		if (!isUnknownToolError(err, "app_provision")) {
			say(`failed to install the ${opts.label} app: ${err instanceof Error ? err.message : String(err)}`)
			return false
		}
	}
	try {
		await mcpToolCall(endpoint, "app_install", { dir: opts.dir })
	} catch (err) {
		// Run from a linked worktree's build while the app is installed from a
		// live checkout: the daemon refuses to re-point the global record into
		// the worktree (it would break the app for every caller once the
		// worktree is removed). Keep the installed copy and run anyway.
		if (isWorktreeRepointRefusal(err)) {
			say(
				`kept the installed ${opts.label} app (not re-pointed into this worktree; ` +
					`\`agentproto app install <dir> --repoint\` does that on purpose).`,
			)
			return true
		}
		say(`failed to install the ${opts.label} app: ${err instanceof Error ? err.message : String(err)}`)
		return false
	}
	return true
}

/** `--max-reviews`: undefined when absent (the workflow default applies),
 *  null when it is not a positive integer. */
export function parseMaxReviews(raw: string | undefined): number | undefined | null {
	if (raw === undefined) return undefined
	if (!/^[1-9][0-9]*$/.test(raw.trim())) return null
	return Number(raw.trim())
}

/** `--review-model-small/large` + `--review-profile` as the `models` override
 *  (role -> {model, profile?}); undefined when no model flag is given, an
 *  error message when `--review-profile` comes without a model flag. */
export function parseReviewModels(values: {
	"review-model-small"?: string
	"review-model-large"?: string
	"review-profile"?: string
}): MaintainReviewModels | undefined | string {
	const small = values["review-model-small"]?.trim()
	const large = values["review-model-large"]?.trim()
	const profile = values["review-profile"]?.trim()
	if (!small && !large) {
		return profile ? "--review-profile needs --review-model-small and/or --review-model-large" : undefined
	}
	const entry = (model: string) => (profile ? { model, profile } : { model })
	return {
		...(small ? { "review.small": entry(small) } : {}),
		...(large ? { "review.large": entry(large) } : {}),
	}
}

/** The `--repo` values actually given (possibly none, possibly repeated). */
function repoValues(values: { repo?: string | string[] }): string[] {
	if (values.repo === undefined) return []
	return Array.isArray(values.repo) ? values.repo : [values.repo]
}

export async function runMaintain(args: readonly string[]): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(USAGE)
		return 0
	}
	const { values } = parseArgs({
		args: [...args],
		allowPositionals: false,
		strict: true,
		options: {
			repo: { type: "string", multiple: true },
			all: { type: "boolean", default: false },
			"apply-merged": { type: "boolean" },
			"apply-reviewed": { type: "boolean" },
			"require-operator-below-guard": { type: "boolean" },
			"resolve-leftovers": { type: "boolean" },
			"max-draft-prs": { type: "string" },
			"review-preset": { type: "string" },
			"review-model-small": { type: "string" },
			"review-model-large": { type: "string" },
			"review-profile": { type: "string" },
			"max-reviews": { type: "string" },
			"worktrees-root": { type: "string", multiple: true },
			wait: { type: "boolean", default: false },
			json: { type: "boolean", default: false },
		},
	})

	const flagPreset = values["review-preset"]
	if (flagPreset !== undefined && !MODEL_ROLE_PRESET_NAMES.includes(flagPreset)) {
		process.stderr.write(
			`agentproto maintain: unknown --review-preset "${flagPreset}" (known: ${MODEL_ROLE_PRESET_NAMES.join(", ")})\n`,
		)
		return 2
	}

	const reviewModels = parseReviewModels(values)
	if (typeof reviewModels === "string") {
		process.stderr.write(`agentproto maintain: ${reviewModels}\n`)
		return 2
	}

	const maxDraftPrs = values["max-draft-prs"]?.trim() === "0" ? 0 : parseMaxReviews(values["max-draft-prs"])
	if (maxDraftPrs === null) {
		process.stderr.write(
			`agentproto maintain: --max-draft-prs must be 0 or a positive integer, got "${values["max-draft-prs"]}"\n`,
		)
		return 2
	}
	const maxReviews = parseMaxReviews(values["max-reviews"])
	if (maxReviews === null) {
		process.stderr.write(
			`agentproto maintain: --max-reviews must be a positive integer, got "${values["max-reviews"]}"\n`,
		)
		return 2
	}

	// The user config's `maintain` section: the --all repo set and the run
	// defaults. An unreadable config must not stop a maintenance run (fall
	// back to flags alone); an INVALID `maintain` section is a typo the
	// operator must see, so it stops here, before any daemon contact.
	const cfg: AgentprotoConfig | undefined = await loadConfig().catch(() => undefined)
	let maintainCfg: ReturnType<typeof readMaintainConfig>
	try {
		maintainCfg = readMaintainConfig(cfg)
	} catch (err) {
		process.stderr.write(`agentproto maintain: ${err instanceof Error ? err.message : String(err)}\n`)
		return 2
	}

	// Repo list: --all resolves the configured set (maintain-repos.ts, shared
	// with the daemon's maintain_run) plus the explicit --repo dirs; without
	// it, exactly one repo — the lone --repo or the cwd's toplevel, as before.
	// (Kept ahead of `withDaemon` on purpose: a malformed invocation must be
	// diagnosed before any daemon contact, and the list itself is the
	// command's first output in --all mode.)
	let repos: string[]
	if (values.all) {
		const worktreesRoot = await resolveWorktreesRoot(undefined)
		let resolved: Awaited<ReturnType<typeof resolveMaintainRepos>>
		try {
			resolved = await resolveMaintainRepos(cfg, {
				worktreesRoot,
				extraRoots: values["worktrees-root"] ?? [],
				repos: repoValues(values),
				resolveRepoRoot: repoRootOf,
			})
		} catch (err) {
			process.stderr.write(`agentproto maintain: ${err instanceof Error ? err.message : String(err)}\n`)
			return 2
		}
		const badExplicit = resolved.skipped.filter(s => s.source === "explicit")
		for (const bad of badExplicit) {
			process.stderr.write(`agentproto maintain: --repo "${bad.path}" is not inside a git repository.\n`)
		}
		if (badExplicit.length > 0) return 2
		for (const bad of resolved.skipped) {
			if (bad.source === "config") {
				process.stderr.write(`agentproto maintain: config maintain.repos "${bad.path}" skipped: ${bad.reason}.\n`)
			}
		}
		repos = resolved.repos
		if (repos.length === 0) {
			process.stderr.write(
				`agentproto maintain: --all found no repos — no worktrees under ${worktreesRoot} and no --repo given.\n`,
			)
			return 2
		}
		process.stdout.write(`agentproto maintain: ${repos.length} repo(s):\n`)
		for (const repo of repos) process.stdout.write(`  ${repo}\n`)
		if (resolved.excluded.length > 0) {
			process.stdout.write(`agentproto maintain: excluded by config maintain.exclude:\n`)
			for (const repo of resolved.excluded) process.stdout.write(`  ${repo}\n`)
		}
		const clones = resolved.skipped.filter(s => s.source === "clone")
		if (clones.length > 0) {
			process.stdout.write(`agentproto maintain: skipped, another clone of a remote already listed:\n`)
			for (const clone of clones) process.stdout.write(`  ${clone.path} (${clone.reason})\n`)
		}
	} else {
		const explicit = repoValues(values)
		const repoRoot = repoRootOf(resolve(explicit[0] ?? process.cwd()))
		if (!repoRoot) {
			process.stderr.write("agentproto maintain: not inside a git repository.\n")
			return 2
		}
		repos = [repoRoot]
	}

	// Flags win; `maintainWorkflowInput` falls back to the config's
	// maxReviews / reviewPreset / notify, then the workflow's own defaults.
	const runOpts: MaintainRunOptions = {
		applyMerged: values["apply-merged"] === true,
		applyReviewed: values["apply-reviewed"] === true,
		requireOperatorBelowGuard: values["require-operator-below-guard"] === true,
		...(values["resolve-leftovers"] === true ? { resolveLeftovers: true } : {}),
		...(maxDraftPrs !== undefined ? { maxDraftPrs } : {}),
		...(flagPreset !== undefined ? { reviewPreset: flagPreset } : {}),
		...(maxReviews !== undefined ? { maxReviews } : {}),
	}

	let appDir: string
	let workflowPath: string
	try {
		;({ appDir, workflowPath } = resolveRepoMaintenanceApp())
	} catch (err) {
		process.stderr.write(
			`agentproto maintain: cannot locate the bundled repo-maintenance app — is @agentproto/apps installed? ${
				err instanceof Error ? err.message : String(err)
			}\n`,
		)
		return 1
	}

	const daemon = await withDaemon("agentproto maintain")
	if (!daemon.ok) return daemon.code

	// The `review` step's `kind:"agent"` step resolves `agent.ref` against the
	// daemon's installed-app registry (`resolveAgentRefsForWorkflow`) — a bare
	// `workflow_run_file` call with no owning app fails compilation ("no agent
	// refs are configured"). `app_install` upserts, so installing on every run
	// is cheap and keeps this shortcut self-sufficient (no separate manual
	// `agentproto app install` step).
	if (!(await provisionBundledApp(daemon.endpoint, { command: "maintain", label: "repo-maintenance", dir: appDir }))) return 1

	// One full workflow per repo, sequential. Any failed run fails the
	// command; later repos still run (a broken repo must not silently skip
	// the rest of the fleet).
	let anyFailed = false
	const runIds: Array<{ repo: string; result: Record<string, unknown> | null }> = []
	const requestedPreset = flagPreset ?? maintainCfg.reviewPreset
	const modelInputs = reviewModelWorkflowInputs(reviewModels)
	for (const repo of repos) {
		if (requestedPreset !== undefined) {
			const shadowed = previewPresetShadowed({
				preset: requestedPreset,
				models: reviewModels,
				repoModels: await loadWorkspaceModelRoles(repo),
				daemonModels: cfg?.models as Record<string, unknown> | undefined,
			})
			for (const x of shadowed) {
				process.stderr.write(
					`agentproto maintain: ${basename(repo)}: preset "${x.preset}" masked for ${x.role}: keeps ${x.model} ` +
						`(source ${x.source}${x.source === "workspace" ? ": the repo's agentproto.json models" : ": the daemon config models"}), ` +
						`not ${x.presetModel}. Override with --review-model-${x.role === "review.small" ? "small" : "large"}.\n`,
				)
			}
		}
		let result: Record<string, unknown>
		try {
			result = (await mcpToolCall(daemon.endpoint, "workflow_run_file", {
				path: workflowPath,
				input: { ...maintainWorkflowInput(repo, runOpts, maintainCfg), ...modelInputs },
				concurrencyGroup: MAINTAIN_CONCURRENCY_GROUP,
				concurrencyLimit: maintainCfg.concurrency ?? DEFAULT_MAINTAIN_CONCURRENCY,
			})) as Record<string, unknown>
		} catch (err) {
			process.stderr.write(`agentproto maintain: ${err instanceof Error ? err.message : String(err)}\n`)
			anyFailed = true
			runIds.push({ repo, result: null })
			continue
		}
		if (result["error"] !== undefined) {
			process.stderr.write(`agentproto maintain: ${String(result["error"])}\n`)
			anyFailed = true
			runIds.push({ repo, result: null })
			continue
		}
		runIds.push({ repo, result })
		if (!values.wait && !values.json) {
			process.stdout.write(
				`✓ Started repo maintenance for ${repo} — run ${String(result["runId"])} (${String(result["status"])}).\n` +
					`  Poll: agentproto workflow status ${String(result["runId"])}\n`,
			)
		}
		if (values.wait) {
			const runId = String(result["runId"])
			process.stderr.write(`agentproto maintain: waiting for run ${runId}…\n`)
			let run: MaintainRunShape
			try {
				run = await waitForRunEnd(() =>
					httpGetJson<MaintainRunShape>(`${daemon.endpoint.url}/workflows/${encodeURIComponent(runId)}`),
				)
			} catch (err) {
				process.stderr.write(`agentproto maintain: ${err instanceof Error ? err.message : String(err)}\n`)
				anyFailed = true
				continue
			}
			const header = repos.length > 1 ? `# ${basename(repo)}\n\n` : ""
			if (values.json) {
				process.stdout.write(JSON.stringify({ repo, run }, null, 2) + "\n")
			} else {
				const report = run.output?.report
				process.stdout.write(header + (typeof report === "string" ? report : "") + "\n")
				if (run.status !== "done") {
					process.stderr.write(
						`agentproto maintain: run ${runId} (${repo}) ended ${run.status}${run.error ? ` — ${run.error}` : ""}\n`,
					)
				}
			}
			if (run.status !== "done") anyFailed = true
		}
	}

	if (values.json && !values.wait) {
		process.stdout.write(JSON.stringify(runIds, null, 2) + "\n")
		return anyFailed ? 1 : 0
	}
	return anyFailed ? 1 : 0
}

/** The slice of a `GET /workflows/:id` run record `--wait` reads. */
export interface MaintainRunShape {
	runId: string
	status: string
	error?: string
	output?: { report?: unknown; gaps?: unknown }
}

/** A run status past which polling is pointless: finished, or parked on a
 *  human (the maintain workflow has no approval/suspend step, but a parked
 *  run would otherwise block `--wait` forever). */
const RUN_END_STATUSES = new Set(["done", "failed", "cancelled", "awaiting-approval", "awaiting-input"])

/** Poll `fetchRun` until the run reaches an end status; returns that record. */
export async function waitForRunEnd(
	fetchRun: () => Promise<MaintainRunShape>,
	opts: { intervalMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<MaintainRunShape> {
	const intervalMs = opts.intervalMs ?? 5_000
	const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
	for (;;) {
		const run = await fetchRun()
		if (RUN_END_STATUSES.has(run.status)) return run
		await sleep(intervalMs)
	}
}

// Re-exported for the `--all` discovery unit tests (and callers that want
// the same seam without reaching into the sibling module).
export { discoverWorktreeOwningRepos, resolveAllRepos }
