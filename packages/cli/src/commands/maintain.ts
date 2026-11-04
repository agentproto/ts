/**
 * `agentproto maintain [--repo <dir>]... [--all] [--apply-merged] [--apply-reviewed] [--require-operator-below-guard] [--review-preset <name>] [--max-reviews <n>] [--worktrees-root <dir>]... [--wait] [--json]`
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
 * Resolves the maintain WORKFLOW.md from the INSTALLED
 * `@agentproto/repo-maintenance` app's registry record. It never installs the
 * app, re-points a record or falls back to a bundled copy; a missing app is
 * an accurate install-required error.
 */
import { parseArgs } from "node:util"
import { basename, join, resolve } from "node:path"
import { mcpToolCall, withDaemon } from "./workflow.js"
import { repoRootOf } from "./worktree.js"
import { resolveWorktreesRoot } from "./worktree.js"
import { discoverWorktreeOwningRepos, normalizeExtraRoots, resolveAllRepos } from "./maintain-discovery.js"
import { loadConfig } from "@agentproto/runtime/config"
import { httpGetJson } from "./_daemon-helpers.js"
import { MODEL_ROLE_PRESET_NAMES } from "@agentproto/runtime"
import { resolveInstalledAppDir } from "./_installed-app.js"

const USAGE = `agentproto maintain — plan/review (and optionally apply) branch + worktree gc for a repo

Usage:
  agentproto maintain [--repo <dir>]... [--all] [--apply-merged] [--apply-reviewed] [--require-operator-below-guard] [--review-preset <name>] [--max-reviews <n>] [--worktrees-root <dir>]... [--wait] [--json]
  agentproto maintain --help

  --repo <dir>     Any dir inside the repo. Repeatable. Default: cwd's git
                   toplevel.
  --all            Run the workflow once per repo: every main repo that owns
                   a worktree under the worktrees root, plus any --repo dirs.
                   The discovered list is printed first; --apply-merged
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
  --max-reviews <n> Most unmerged branches to send to a reviewer this run
                   (newest tip first). Default: the workflow's own (40).
                   Branches with a stored verdict are never re-reviewed, so
                   repeated runs walk the backlog.
  --worktrees-root <dir>
                   With --all: also scan this dir for worktrees (repeatable), in
                   addition to the configured worktrees root. A dir may hold
                   worktrees directly (\`<dir>/<slug>\`) or in buckets
                   (\`<dir>/<repo>/<slug>\`).
  --wait           Block until each run ends, then print its markdown report
                   (exit 0 when all done, 1 when any failed/was cancelled).
  --json           Print the raw workflow_run_file reply (with --wait: the
                   finished run records, one per repo).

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
  agentproto maintain --max-reviews 10 --wait
  agentproto maintain --wait
`

/** `--max-reviews`: undefined when absent (the workflow default applies),
 *  null when it is not a positive integer. */
export function parseMaxReviews(raw: string | undefined): number | undefined | null {
	if (raw === undefined) return undefined
	if (!/^[1-9][0-9]*$/.test(raw.trim())) return null
	return Number(raw.trim())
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
			"review-preset": { type: "string" },
			"max-reviews": { type: "string" },
			"worktrees-root": { type: "string", multiple: true },
			wait: { type: "boolean", default: false },
			json: { type: "boolean", default: false },
		},
	})

	const reviewPreset = values["review-preset"]
	if (reviewPreset !== undefined && !MODEL_ROLE_PRESET_NAMES.includes(reviewPreset)) {
		process.stderr.write(
			`agentproto maintain: unknown --review-preset "${reviewPreset}" (known: ${MODEL_ROLE_PRESET_NAMES.join(", ")})\n`,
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

	// Repo list: --all discovers every main repo owning a worktree under the
	// worktrees root (plus the explicit --repo dirs); without it, exactly one
	// repo — the lone --repo or the cwd's toplevel, as before.
	// (Kept ahead of `withDaemon` on purpose: a malformed invocation must be
	// diagnosed before any daemon contact, and the list itself is the
	// command's first output in --all mode.)
	let repos: string[]
	if (values.all) {
		const worktreesRoot = await resolveWorktreesRoot(undefined)
		const explicit = repoValues(values).map((dir) => {
			const root = repoRootOf(resolve(dir))
			if (!root) {
				process.stderr.write(`agentproto maintain: --repo "${dir}" is not inside a git repository.\n`)
				return null
			}
			return root
		})
		if (explicit.some((r) => r === null)) return 2
		// Config `worktrees.extraRoots` first, then the flag. An unreadable
		// config must not stop a maintenance run: fall back to the flag alone.
		const cfg = await loadConfig().catch(() => undefined)
		const extraRoots = normalizeExtraRoots([...(cfg?.worktrees?.extraRoots ?? []), ...(values["worktrees-root"] ?? [])])
		repos = await resolveAllRepos([worktreesRoot, ...extraRoots], explicit as string[])
		if (repos.length === 0) {
			process.stderr.write(
				`agentproto maintain: --all found no repos — no worktrees under ${worktreesRoot} and no --repo given.\n`,
			)
			return 2
		}
		process.stdout.write(`agentproto maintain: ${repos.length} repo(s):\n`)
		for (const repo of repos) process.stdout.write(`  ${repo}\n`)
	} else {
		const explicit = repoValues(values)
		const repoRoot = repoRootOf(resolve(explicit[0] ?? process.cwd()))
		if (!repoRoot) {
			process.stderr.write("agentproto maintain: not inside a git repository.\n")
			return 2
		}
		repos = [repoRoot]
	}

	const daemon = await withDaemon("agentproto maintain")
	if (!daemon.ok) return daemon.code

	// The `review` step's `kind:"agent"` step resolves `agent.ref` against the
	// daemon's installed-app registry (`resolveAgentRefsForWorkflow`), and the
	// app owns that AGENT.md. Resolve its canonical installed dir from the
	// registry; never install, re-point or fall back to a bundled copy.
	let appDir: string
	try {
		appDir = await resolveInstalledAppDir(daemon.endpoint, "@agentproto/repo-maintenance")
	} catch (err) {
		process.stderr.write(`agentproto maintain: ${err instanceof Error ? err.message : String(err)}\n`)
		return 1
	}
	const workflowPath = join(appDir, ".agentproto", "workflows", "maintain", "WORKFLOW.md")

	// One full workflow per repo, sequential. Any failed run fails the
	// command; later repos still run (a broken repo must not silently skip
	// the rest of the fleet).
	let anyFailed = false
	const runIds: Array<{ repo: string; result: Record<string, unknown> | null }> = []
	for (const repo of repos) {
		let result: Record<string, unknown>
		try {
			result = (await mcpToolCall(daemon.endpoint, "workflow_run_file", {
				path: workflowPath,
				input: {
					repoRoot: repo,
					applyMerged: values["apply-merged"] === true,
					applyReviewed: values["apply-reviewed"] === true,
					...(values["require-operator-below-guard"] === true ? { requireOperatorBelowGuard: true } : {}),
					...(reviewPreset !== undefined ? { reviewPreset } : {}),
					...(maxReviews !== undefined ? { maxReviews } : {}),
				},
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
