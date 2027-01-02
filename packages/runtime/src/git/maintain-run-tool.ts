/**
 * `maintain_run`: the daemon-side twin of `agentproto maintain`, so a routine
 * (`target.tool: maintain_run`) or any MCP caller can run repo maintenance
 * over every repo the operator's config names, not just one.
 *
 * Why it exists: a routine with a `workflow` target runs the `maintain`
 * workflow for exactly one `repoRoot` (the registrar injects the routine's
 * workspace), and multi-repo discovery only existed in the CLI. The shipped
 * routines therefore had to hardcode a repo path and a chat id. This tool
 * reads both from the user config's `maintain` section
 * (`maintain-repos.ts`), so the shipped routines stay generic.
 *
 * Behaviour: `all: true` resolves the repo list from the config
 * (`resolveMaintainRepos`), else the explicit `repos` (refused when neither).
 * Installs the bundled repo-maintenance app (an `app_install` refused as a
 * worktree re-point keeps the installed copy, as the CLI does), then starts
 * ONE `maintain` workflow run per repo through `workflow_run_file`, which
 * returns as soon as the run is created. So the tool answers immediately with
 * `{repo, runId}` per repo and never holds a cron tick. A repo that fails to
 * start is reported and the next ones still start.
 *
 * Concurrency: every run is started in the runner's `maintain` concurrency
 * group with `maintain.concurrency` (default 2) as its limit, so `all: true`
 * over many repos no longer runs every git-heavy plan and reviewer fan-out at
 * once: the runs over the cap come back with status `queued` and start as the
 * running ones end.
 *
 * Models: `models` overrides the reviewer model per role (`review.small`,
 * `review.large`) at the workflow's `input` layer, the highest one, so it wins
 * over a repo's `agentproto.json` `models` pin. When a requested
 * `reviewPreset` is masked by such a pin (or the daemon config `models`), the
 * reply's `presetShadowed` says so per repo, and so does the run's report.
 *
 * Supervisor: every reviewer session of every run nests under ONE session, so
 * a pass over many repos reads as an agent with children instead of dozens of
 * anonymous roots. It is the `supervisorSessionId` input, else the app's own
 * `repo-maintenance` agent: its live session, started when there is none (a
 * permanent root, on the `review.large` role's model and profile, so the model
 * stays a config matter). If it cannot start, the runs still do, and
 * `supervisorError` says why.
 */

import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { loadConfig as defaultLoadConfig, type AgentprotoConfig } from "../config/config.js"
import { DEFAULT_MAINTAIN_CONCURRENCY } from "../config/config-schema.js"
import {
	MODEL_ROLE_PRESET_NAMES,
	listModelRoles,
	normalizeModelRoleValue,
	presetShadowedRoles,
	type ModelRoleValue,
	type PresetShadowedRole,
	type ResolvedModelRole,
} from "../model-roles.js"
import { loadWorkspaceModelRoles } from "../model-roles-tools.js"
import {
	mainRepoRootOf,
	maintainWorkflowInput,
	readMaintainConfig,
	resolveMaintainRepos,
	type MaintainRunOptions,
	type ResolvedMaintainRepos,
} from "./maintain-repos.js"
import type { WorkspaceEntry } from "../config/workspaces-config.js"
import { findLiveLabelHolder } from "../orchestration/lineage-handover.js"
import type { SessionDescriptor } from "../sessions/contract.js"

export type MaintainDispatchTool = (name: string, inputs: Record<string, unknown>) => Promise<unknown>

export interface MaintainRunDeps {
	/** The daemon's in-process tool dispatch (`app_install`, `workflow_run_file`). */
	dispatchTool: MaintainDispatchTool
	/** Default: `loadConfig()` (`~/.agentproto/config.json`). */
	loadConfig?: () => Promise<AgentprotoConfig>
	/** Default: the bundled app under `@agentproto/apps`. */
	resolveApp?: () => { appDir: string; workflowPath: string }
	/** The registered workspaces. Default: `<home>/.agentproto/workspaces.json`. */
	loadWorkspaces?: () => Promise<WorkspaceEntry[]>
	/** Dir -> main repo root. Default: `git rev-parse --git-common-dir`. */
	resolveRepoRoot?: (dir: string) => string | null
	env?: NodeJS.ProcessEnv
	home?: string
	/** A repo's agentproto.json `models` block. Default {@link loadWorkspaceModelRoles}. */
	loadRepoModels?: (repo: string) => Promise<Record<string, unknown> | undefined>
	/** Where the maintenance agent's live session is looked up. */
	sessions?: { list(): SessionDescriptor[] }
}

/** Label of the app's permanent agent, the parent of every reviewer session. */
export const MAINTENANCE_AGENT_LABEL = "repo-maintenance"

/** The reviewer roles the maintain workflow resolves. */
export const MAINTAIN_REVIEW_ROLES = ["review.small", "review.large"] as const
export type MaintainReviewRole = (typeof MAINTAIN_REVIEW_ROLES)[number]

/** The runner concurrency group every maintain run is started in. */
export const MAINTAIN_CONCURRENCY_GROUP = "maintain"

const reviewModelOverrideSchema = z.union([
	z.string().min(1),
	z.object({ model: z.string().min(1), profile: z.string().min(1).optional() }).strict(),
])
export type MaintainReviewModels = Partial<Record<MaintainReviewRole, string | { model: string; profile?: string }>>

/**
 * `models` (role -> model or `{model, profile}`) as the maintain workflow's
 * inputs: `reviewModelSmall` / `reviewProfileSmall` / `reviewModelLarge` /
 * `reviewProfileLarge`, which the workflow hands to `model_roles` as its
 * `input` layer (highest precedence).
 */
export function reviewModelWorkflowInputs(models: MaintainReviewModels | undefined): Record<string, string> {
	const out: Record<string, string> = {}
	for (const [role, suffix] of [
		["review.small", "Small"],
		["review.large", "Large"],
	] as const) {
		const entry = normalizeModelRoleValue(models?.[role])
		if (!entry) continue
		out[`reviewModel${suffix}`] = entry.model
		if (entry.profile !== undefined) out[`reviewProfile${suffix}`] = entry.profile
	}
	return out
}

/**
 * What the run's `modelRoles` step will report as `presetShadowed`, computed
 * up front so the caller learns it with the runIds: the review roles where
 * the requested `preset` loses to the repo's agentproto.json `models` or the
 * daemon config `models`. Empty without a requested preset.
 */
export function previewPresetShadowed(args: {
	preset: string | undefined
	models: MaintainReviewModels | undefined
	repoModels: Record<string, unknown> | undefined
	daemonModels: Record<string, unknown> | undefined
}): PresetShadowedRole[] {
	if (args.preset === undefined) return []
	const input: Record<string, ModelRoleValue> = {}
	for (const role of MAINTAIN_REVIEW_ROLES) {
		const entry = normalizeModelRoleValue(args.models?.[role])
		if (entry) input[role] = entry
	}
	const resolved = listModelRoles(
		{ input, workspace: args.repoModels, daemon: args.daemonModels, preset: args.preset },
		MAINTAIN_REVIEW_ROLES,
	)
	return presetShadowedRoles(resolved, args.preset)
}

const notifySchema = z
	.object({
		provider: z.enum(["telegram", "agentpush"]).optional(),
		alias: z.string().min(1).optional(),
		address: z.string().min(1).optional(),
		source: z.string().min(1).optional(),
		channel: z.string().min(1).optional(),
	})
	.strict()

export const maintainRunInputShape = {
	repos: z
		.array(z.string().min(1))
		.optional()
		.describe("Repos to maintain (any dir inside each; `~/` expands). With `all`, added on top of the config's list."),
	all: z
		.boolean()
		.optional()
		.describe(
			"Maintain every repo agentproto manages: registered workspaces (`agentproto workspace add`, not " +
				"app-owned, path = a git toplevel, unless `maintain.workspaces` is false), repos owning a worktree under " +
				"`worktrees.root` + `worktrees.extraRoots` (unless `maintain.discover` is false), plus `maintain.repos`, " +
				"minus `maintain.exclude`. Several clones of one `origin` count once (named > workspace > latest fetch); " +
				"the others are listed in `skipped` as `clone-of:<repo>`.",
		),
	applyMerged: z.boolean().optional().describe("Apply branch_gc (reclaim-class) + worktree_gc after review. Default false."),
	applyReviewed: z
		.boolean()
		.optional()
		.describe("With applyMerged, also reclaim review-class branches whose stored verdict agreed. Default false."),
	requireOperatorBelowGuard: z
		.boolean()
		.optional()
		.describe("Below branch_gc's line-coverage guard, only an operator approval reclaims."),
	resolveLeftovers: z
		.boolean()
		.optional()
		.describe(
			"With applyMerged, settle work left by stopped sessions, once quiet for 1 to 48 h depending on how the last one ended: commit uncommitted changes locally, " +
				"push reviewed `salvage` work as a draft PR (never unpushed work to a public repo) and remove its worktree. " +
				"Doubtful cases are listed in the report, untouched. Default false.",
		),
	maxDraftPrs: z
		.number()
		.int()
		.min(0)
		.optional()
		.describe("With resolveLeftovers, most draft PRs opened per repo and run. Default 5."),
	maxReviews: z
		.number()
		.int()
		.min(1)
		.optional()
		.describe("Most branches sent to a reviewer per repo. Default: config `maintain.maxReviews`, else the workflow's (40)."),
	reviewPreset: z
		.enum(MODEL_ROLE_PRESET_NAMES)
		.optional()
		.describe("Reviewer model preset. Default: config `maintain.reviewPreset`, else the daemon's `modelRolePreset`."),
	models: z
		.object({ "review.small": reviewModelOverrideSchema.optional(), "review.large": reviewModelOverrideSchema.optional() })
		.strict()
		.optional()
		.describe(
			"Reviewer model per role for this run: `{ \"review.small\"?: model | {model, profile?}, \"review.large\"?: ... }`. " +
				"Highest precedence (the workflow's `input` layer): wins over the repo's agentproto.json `models`, the " +
				"daemon config `models` and `reviewPreset`. `profile` is the named auth profile the reviewer bills.",
		),
	notify: notifySchema
		.optional()
		.describe("Report target `{ provider?, alias?, address?, source? }`. Default: config `maintain.notify`, else none."),
	lowDiskFreeGb: z
		.number()
		.nonnegative()
		.optional()
		.describe("Alert through the notify target when free space on the repo/worktree volume drops below this many GiB. Default: config `maintain.lowDiskFreeGb`, else the workflow's (20)."),
	supervisorSessionId: z
		.string()
		.min(1)
		.optional()
		.describe("Session every reviewer session nests under. Default: the app's permanent `repo-maintenance` agent, started when it is not live."),
}

const maintainRunInputSchema = z.object(maintainRunInputShape).strict()
export type MaintainRunInput = z.infer<typeof maintainRunInputSchema>

export interface MaintainRunRepoResult {
	repo: string
	runId?: string
	/** The run's status at start: `running`, or `queued` while it waits for a concurrency slot. */
	status?: string
	error?: string
	/** The requested `reviewPreset` lost to a pinned model for these roles (repo or daemon `models`). */
	presetShadowed?: PresetShadowedRole[]
}

export interface MaintainRunResult {
	runs: MaintainRunRepoResult[]
	/** `installed`, or `kept` when the app was already installed from another folder or source. */
	app: "installed" | "kept"
	/** Why the installed app was kept. */
	appNote?: string
	skipped: ResolvedMaintainRepos["skipped"]
	excluded: string[]
	/** Most runs executing at once (`maintain.concurrency`); the others start `queued`. */
	concurrency: number
	/** The session the reviewer sessions nest under. */
	supervisorSessionId?: string
	/** Why the maintenance agent could not start; the reviewers are then root sessions. */
	supervisorError?: string
}

/** The live session of the app's permanent agent, started when there is none. */
async function ensureMaintenanceAgent(deps: MaintainRunDeps, appDir: string): Promise<string> {
	const live = deps.sessions && findLiveLabelHolder({ list: () => deps.sessions!.list().filter(d => !d.parentSessionId) }, MAINTENANCE_AGENT_LABEL)
	if (live) return live.id
	const roles = readToolReply(await deps.dispatchTool("model_roles", { roles: ["review.large"] }))
	if (roles.isError) throw new Error(errorText(roles.payload))
	const role = (roles.payload as { roles?: ResolvedModelRole[] }).roles?.[0]
	const reply = readToolReply(
		await deps.dispatchTool("agent_start", {
			harness: role?.adapter ?? "claude-code",
			...(role ? { model: role.model } : {}),
			...(role?.route ? { route: { gateway: role.route } } : {}),
			...(role?.profile ? { access: { profileRef: role.profile } } : {}),
			agentPath: join(appDir, ".agentproto", "agents", "repo-maintenance", "AGENT.md"),
			label: MAINTENANCE_AGENT_LABEL,
			exclusiveLabel: true,
			keepAlive: true,
		}),
	)
	if (reply.isError) throw new Error(errorText(reply.payload))
	const { id } = (reply.payload ?? {}) as { id?: unknown }
	if (typeof id !== "string") throw new Error("agent_start returned no session id")
	return id
}

/** The bundled repo-maintenance app dir + its `maintain` WORKFLOW.md,
 *  resolved through `@agentproto/apps`'s own package (monorepo or npm). */
export function resolveRepoMaintenanceApp(): { appDir: string; workflowPath: string } {
	const require = createRequire(import.meta.url)
	const appDir = join(dirname(require.resolve("@agentproto/apps/package.json")), "repo-maintenance")
	return { appDir, workflowPath: join(appDir, ".agentproto", "workflows", "maintain", "WORKFLOW.md") }
}

/** Read a dispatched tool's reply: the MCP envelope's first text block,
 *  JSON-parsed when it is JSON, plus its `isError` flag. */
function readToolReply(reply: unknown): { isError: boolean; payload: unknown } {
	if (!reply || typeof reply !== "object") return { isError: false, payload: reply }
	const env = reply as { content?: Array<{ type?: string; text?: unknown }>; isError?: unknown }
	const text = env.content?.find(c => c.type === "text")?.text
	if (typeof text !== "string") return { isError: env.isError === true, payload: reply }
	let payload: unknown = text
	try {
		payload = JSON.parse(text)
	} catch {
		// plain-text reply, kept as is
	}
	return { isError: env.isError === true, payload }
}

function errorText(payload: unknown): string {
	if (payload && typeof payload === "object" && "error" in payload) return String((payload as { error: unknown }).error)
	return typeof payload === "string" ? payload : JSON.stringify(payload)
}

/**
 * The whole `maintain_run` behaviour, transport-free (the MCP handler below
 * wraps it). Throws on a caller error (no repos, invalid config, nothing to
 * maintain, the app cannot be installed); per-repo start failures are
 * reported in `runs[].error`, never thrown.
 */
export async function runMaintainRun(input: MaintainRunInput, deps: MaintainRunDeps): Promise<MaintainRunResult> {
	const explicit = input.repos ?? []
	if (input.all !== true && explicit.length === 0) {
		throw new Error("maintain_run: pass `all: true` (repos from the daemon config's `maintain` section) or `repos`.")
	}
	const loadConfig = deps.loadConfig ?? (() => defaultLoadConfig())
	const config = await loadConfig()
	const maintain = readMaintainConfig(config)

	let resolved: ResolvedMaintainRepos
	if (input.all === true) {
		resolved = await resolveMaintainRepos(config, {
			repos: explicit,
			...(deps.loadWorkspaces ? { workspaces: await deps.loadWorkspaces() } : {}),
			...(deps.resolveRepoRoot ? { resolveRepoRoot: deps.resolveRepoRoot } : {}),
			...(deps.env ? { env: deps.env } : {}),
			...(deps.home ? { home: deps.home } : {}),
		})
	} else {
		// Explicit repos only: no discovery, no config repos, no exclude.
		resolved = await resolveMaintainRepos(
			{ ...config, maintain: { discover: false, workspaces: false } },
			{
				repos: explicit,
				...(deps.resolveRepoRoot ? { resolveRepoRoot: deps.resolveRepoRoot } : {}),
				...(deps.home ? { home: deps.home } : {}),
			},
		)
	}
	if (resolved.repos.length === 0) {
		const why = resolved.skipped.map(s => `${s.path}: ${s.reason}`).join("; ")
		throw new Error(`maintain_run: no repo to maintain${why ? ` (${why})` : ""}.`)
	}

	const { appDir, workflowPath } = (deps.resolveApp ?? resolveRepoMaintenanceApp)()
	// The `review` step's agent ref resolves against the installed-app
	// registry, so the app must be installed. `app_provision` installs it, or
	// keeps the copy the user installed from their own folder.
	let app: MaintainRunResult["app"] = "installed"
	let appNote: string | undefined
	let installError: string | undefined
	try {
		const reply = readToolReply(await deps.dispatchTool("app_provision", { dir: appDir }))
		if (reply.isError) installError = errorText(reply.payload)
		else {
			const result = reply.payload as { action?: string; message?: string; refusal?: { reason?: string } }
			if (result.action === "kept") {
				app = "kept"
				appNote = result.message
			} else if (result.action === "refused") {
				installError = result.refusal?.reason ?? result.message ?? "refused"
			}
		}
	} catch (err) {
		installError = err instanceof Error ? err.message : String(err)
	}
	if (installError !== undefined) {
		throw new Error(`maintain_run: failed to install the repo-maintenance app: ${installError}`)
	}

	const opts: MaintainRunOptions = {
		...(input.applyMerged !== undefined ? { applyMerged: input.applyMerged } : {}),
		...(input.applyReviewed !== undefined ? { applyReviewed: input.applyReviewed } : {}),
		...(input.requireOperatorBelowGuard !== undefined ? { requireOperatorBelowGuard: input.requireOperatorBelowGuard } : {}),
		...(input.resolveLeftovers !== undefined ? { resolveLeftovers: input.resolveLeftovers } : {}),
		...(input.maxDraftPrs !== undefined ? { maxDraftPrs: input.maxDraftPrs } : {}),
		...(input.maxReviews !== undefined ? { maxReviews: input.maxReviews } : {}),
		...(input.reviewPreset !== undefined ? { reviewPreset: input.reviewPreset } : {}),
		...(input.notify !== undefined ? { notify: input.notify } : {}),
		...(input.lowDiskFreeGb !== undefined ? { lowDiskFreeGb: input.lowDiskFreeGb } : {}),
	}
	const concurrency = maintain.concurrency ?? DEFAULT_MAINTAIN_CONCURRENCY
	const modelInputs = reviewModelWorkflowInputs(input.models)
	let supervisorSessionId = input.supervisorSessionId
	let supervisorError: string | undefined
	if (supervisorSessionId === undefined) {
		try {
			supervisorSessionId = await ensureMaintenanceAgent(deps, appDir)
		} catch (err) {
			supervisorError = err instanceof Error ? err.message : String(err)
		}
	}
	const requestedPreset = input.reviewPreset ?? maintain.reviewPreset
	const loadRepoModels = deps.loadRepoModels ?? loadWorkspaceModelRoles
	const daemonModels = config.models as Record<string, unknown> | undefined
	const runs: MaintainRunRepoResult[] = []
	for (const repo of resolved.repos) {
		let presetShadowed: PresetShadowedRole[] = []
		try {
			presetShadowed = previewPresetShadowed({
				preset: requestedPreset,
				models: input.models,
				repoModels: requestedPreset === undefined ? undefined : await loadRepoModels(repo),
				daemonModels,
			})
		} catch {
			// Advisory only: the run's own report says it again.
		}
		const shadowed = presetShadowed.length > 0 ? { presetShadowed } : {}
		try {
			const reply = readToolReply(
				await deps.dispatchTool("workflow_run_file", {
					path: workflowPath,
					input: { ...maintainWorkflowInput(repo, opts, maintain), ...modelInputs },
					concurrencyGroup: MAINTAIN_CONCURRENCY_GROUP,
					concurrencyLimit: concurrency,
					...(supervisorSessionId !== undefined ? { supervisorSessionId } : {}),
				}),
			)
			const payload = (reply.payload && typeof reply.payload === "object" ? reply.payload : {}) as Record<string, unknown>
			if (reply.isError || payload["error"] !== undefined || typeof payload["runId"] !== "string") {
				runs.push({
					repo,
					...(typeof payload["runId"] === "string" ? { runId: payload["runId"] } : {}),
					error: errorText(reply.payload),
					...shadowed,
				})
				continue
			}
			runs.push({ repo, runId: payload["runId"], status: String(payload["status"] ?? "running"), ...shadowed })
		} catch (err) {
			runs.push({ repo, error: err instanceof Error ? err.message : String(err), ...shadowed })
		}
	}
	return {
		runs,
		app,
		...(appNote !== undefined ? { appNote } : {}),
		skipped: resolved.skipped,
		excluded: resolved.excluded,
		concurrency,
		...(supervisorSessionId !== undefined ? { supervisorSessionId } : {}),
		...(supervisorError !== undefined ? { supervisorError } : {}),
	}
}

export function registerMaintainRunTools(server: McpServer, deps: MaintainRunDeps): void {
	server.tool(
		"maintain_run",
		"Run repo maintenance (the bundled repo-maintenance app's `maintain` workflow: plan worktree/branch gc, review " +
			"unmerged branches, optionally apply) over several repos at once. `all: true` takes the repo list from the " +
			"registered workspaces + discovered worktree-owning repos + `maintain.repos` - `maintain.exclude` (daemon config " +
			"`maintain` section), one checkout per `origin` (other clones listed in `skipped`); " +
			"else pass `repos`. `maxReviews`/`reviewPreset`/`notify` default to `maintain.*` in the config. `models` " +
			"overrides the reviewer model per role (`review.small`/`review.large`, `{model, profile?}`) above every other " +
			"layer, including a repo's agentproto.json pin; a `reviewPreset` masked by such a pin is listed per repo in " +
			"`presetShadowed`. Creates one background run per repo and returns at once with `runs: [{repo, runId, status}]` " +
			"(poll each with `workflow_status`): at most `maintain.concurrency` (default 2) execute at once, the others are " +
			"`queued` and start as those end. A repo that fails to start is reported in its `error` and does not stop the others. " +
			"Reviewer sessions nest under the permanent `repo-maintenance` agent (started if needed) unless `supervisorSessionId` is given.",
		maintainRunInputShape,
		async input => {
			try {
				const result = await runMaintainRun(input, deps)
				const started = result.runs.filter(r => r.error === undefined).length
				return {
					content: [{ type: "text" as const, text: JSON.stringify(result) }],
					...(started === 0 ? { isError: true } : {}),
				}
			} catch (err) {
				return {
					content: [{ type: "text" as const, text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }],
					isError: true,
				}
			}
		},
	)
}
