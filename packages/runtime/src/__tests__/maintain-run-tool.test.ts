/**
 * `maintain_run`: the daemon tool a routine targets to maintain every repo
 * the user config names. `all: true` reads the config's `maintain` section
 * and starts one `maintain` workflow run per repo; config defaults vs
 * explicit inputs; refused without `repos` or `all`; one repo failing to
 * start does not stop the others; a worktree re-point refusal on install is
 * tolerated. Dispatch is faked: the assertions are on the tool calls made.
 */

import { describe, it, expect, afterEach } from "vitest"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { realpathSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { AgentprotoConfig } from "../config/config.js"
import type { SessionDescriptor } from "../sessions/contract.js"
import { registerMaintainRunTools, runMaintainRun, type MaintainRunDeps } from "../git/maintain-run-tool.js"

const cleanup: string[] = []
afterEach(async () => {
	for (const p of cleanup.splice(0)) await rm(p, { recursive: true, force: true }).catch(() => {})
})

function git(cwd: string, ...args: string[]): void {
	const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" })
	if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`)
}

async function tmp(prefix: string): Promise<string> {
	const dir = realpathSync(await mkdtemp(join(tmpdir(), prefix)))
	cleanup.push(dir)
	return dir
}

async function makeRepo(name: string): Promise<string> {
	const root = await tmp(`maintain-run-${name}-`)
	git(root, "init", "-q", "-b", "main")
	git(root, "config", "user.email", "t@t.t")
	git(root, "config", "user.name", "t")
	await writeFile(join(root, "f"), "x")
	git(root, "add", ".")
	git(root, "commit", "-q", "-m", "init")
	return root
}

async function makeWorktreesRoot(repos: string[]): Promise<string> {
	const root = await tmp("maintain-run-root-")
	for (const [i, repo] of repos.entries()) {
		await mkdir(join(root, `bucket-${i}`), { recursive: true })
		git(repo, "worktree", "add", "-q", join(root, `bucket-${i}`, "wt"), "-b", `wt/${i}`)
	}
	return root
}

const ok = (payload: unknown) => ({ content: [{ type: "text", text: JSON.stringify(payload) }] })
const err = (message: string) => ({ content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true })

interface Call {
	name: string
	inputs: Record<string, unknown>
}

function fakeDeps(
	config: AgentprotoConfig,
	opts: { failRepo?: string; throwRepo?: string; installReply?: unknown; agentError?: string } = {},
): { deps: MaintainRunDeps; calls: Call[] } {
	const calls: Call[] = []
	let n = 0
	const deps: MaintainRunDeps = {
		loadConfig: async () => config,
		resolveApp: () => ({ appDir: "/apps/repo-maintenance", workflowPath: "/apps/repo-maintenance/maintain/WORKFLOW.md" }),
		env: {},
		loadWorkspaces: async () => [],
		dispatchTool: async (name, inputs) => {
			calls.push({ name, inputs })
			if (name === "app_provision") return opts.installReply ?? ok({ appId: "repo-maintenance", action: "installed" })
			if (name === "model_roles") return ok({ roles: [{ role: "review.large", model: "model-x", profile: "sub-x" }] })
			if (name === "agent_start") {
				if (opts.agentError) return err(opts.agentError)
				return ok({ id: "sess_started" })
			}
			const repo = (inputs["input"] as { repoRoot: string }).repoRoot
			if (repo === opts.throwRepo) throw new Error("boom")
			if (repo === opts.failRepo) return err("workflow load failed")
			n += 1
			// Mirrors the runner's admission: over `concurrencyLimit` a run is queued.
			const limit = typeof inputs["concurrencyLimit"] === "number" ? inputs["concurrencyLimit"] : Infinity
			return ok({ runId: `run_${n}`, status: n > limit ? "queued" : "running" })
		},
	}
	return { deps, calls }
}

const runInputs = (calls: Call[]) =>
	calls.filter(c => c.name === "workflow_run_file").map(c => c.inputs["input"] as Record<string, unknown>)

describe("maintain_run", () => {
	it("all:true reads the config and starts one run per repo, after installing the app", { timeout: 30_000 }, async () => {
		const a = await makeRepo("a")
		const b = await makeRepo("b")
		const c = await makeRepo("c")
		const root = await makeWorktreesRoot([a, b])
		const { deps, calls } = fakeDeps({ worktrees: { root }, maintain: { repos: [c], exclude: [b] } })

		const res = await runMaintainRun({ all: true, applyMerged: true }, deps)

		expect(calls[0]).toEqual({ name: "app_provision", inputs: { dir: "/apps/repo-maintenance" } })
		expect(calls.slice(1).map(c => c.name)).toEqual(["model_roles", "agent_start", "workflow_run_file", "workflow_run_file"])
		expect(calls[3]?.inputs["path"]).toBe("/apps/repo-maintenance/maintain/WORKFLOW.md")
		expect(runInputs(calls).map(i => i["repoRoot"])).toEqual([a, c])
		expect(res.runs).toEqual([
			{ repo: a, runId: "run_1", status: "running" },
			{ repo: c, runId: "run_2", status: "running" },
		])
		expect(res.excluded).toEqual([b])
		expect(res.app).toBe("installed")
	})

	it("takes maxReviews/reviewPreset/notify from config.maintain when the inputs are absent", { timeout: 30_000 }, async () => {
		const a = await makeRepo("a")
		const notify = { provider: "telegram" as const, address: "123" }
		const { deps, calls } = fakeDeps({ maintain: { discover: false, repos: [a], maxReviews: 5, reviewPreset: "sonnet", notify } })

		await runMaintainRun({ all: true, applyMerged: true }, deps)

		expect(runInputs(calls)).toEqual([
			{ repoRoot: a, applyMerged: true, applyReviewed: false, maxReviews: 5, reviewPreset: "sonnet", notify },
		])
	})

	it("explicit inputs win over config.maintain", { timeout: 30_000 }, async () => {
		const a = await makeRepo("a")
		const { deps, calls } = fakeDeps({
			maintain: { discover: false, repos: [a], maxReviews: 5, reviewPreset: "sonnet", notify: { address: "123" } },
		})

		await runMaintainRun(
			{ all: true, maxReviews: 2, reviewPreset: "opus", notify: { provider: "agentpush", source: "ch" }, applyReviewed: true },
			deps,
		)

		expect(runInputs(calls)).toEqual([
			{
				repoRoot: a,
				applyMerged: false,
				applyReviewed: true,
				maxReviews: 2,
				reviewPreset: "opus",
				notify: { provider: "agentpush", source: "ch" },
			},
		])
	})

	it("explicit repos without all: no discovery, no config repos, no exclude", { timeout: 30_000 }, async () => {
		const a = await makeRepo("a")
		const b = await makeRepo("b")
		const root = await makeWorktreesRoot([a])
		const { deps, calls } = fakeDeps({ worktrees: { root }, maintain: { repos: [a], exclude: [b] } })

		const res = await runMaintainRun({ repos: [b] }, deps)

		expect(runInputs(calls).map(i => i["repoRoot"])).toEqual([b])
		expect(res.runs).toHaveLength(1)
	})

	it("refuses without repos or all, before installing anything", async () => {
		const { deps, calls } = fakeDeps({})
		await expect(runMaintainRun({}, deps)).rejects.toThrow(/pass `all: true`/)
		await expect(runMaintainRun({ all: false, repos: [] }, deps)).rejects.toThrow(/pass `all: true`/)
		expect(calls).toEqual([])
	})

	it("a repo failing to start does not stop the following ones", { timeout: 30_000 }, async () => {
		const a = await makeRepo("a")
		const b = await makeRepo("b")
		const c = await makeRepo("c")
		const { deps, calls } = fakeDeps(
			{ maintain: { discover: false, repos: [a, b, c] } },
			{ throwRepo: a, failRepo: b },
		)

		const res = await runMaintainRun({ all: true }, deps)

		expect(runInputs(calls).map(i => i["repoRoot"])).toEqual([a, b, c])
		expect(res.runs).toEqual([
			{ repo: a, error: "boom" },
			{ repo: b, error: "workflow load failed" },
			{ repo: c, runId: "run_1", status: "running" },
		])
	})

	it("keeps an app installed from another folder, and fails when the app cannot be provided", { timeout: 30_000 }, async () => {
		const a = await makeRepo("a")
		const config = { maintain: { discover: false, repos: [a] } }
		const kept = fakeDeps(config, { installReply: ok({ appId: "repo-maintenance", action: "kept", reason: "installed-by-hand", message: '"repo-maintenance" is already installed from /my/checkout; kept as it is.' }) })
		const res = await runMaintainRun({ all: true }, kept.deps)
		expect(res.app).toBe("kept")
		expect(res.appNote).toBe('"repo-maintenance" is already installed from /my/checkout; kept as it is.')
		expect(res.runs).toHaveLength(1)

		const refused = fakeDeps(config, { installReply: ok({ appId: "repo-maintenance", action: "refused", refusal: { code: "acme-no-right", reason: "No right is recorded." } }) })
		await expect(runMaintainRun({ all: true }, refused.deps)).rejects.toThrow(/failed to install the repo-maintenance app: No right is recorded\./)

		const broken = fakeDeps(config, { installReply: err("app_provision: boom") })
		await expect(runMaintainRun({ all: true }, broken.deps)).rejects.toThrow(/failed to install the repo-maintenance app/)
		expect(broken.calls.map(c => c.name)).toEqual(["app_provision"])
	})

	it("the MCP tool answers at once with the run ids, isError only when no run started", { timeout: 30_000 }, async () => {
		const a = await makeRepo("a")
		const server = new McpServer({ name: "t", version: "0" })
		const { deps } = fakeDeps({ maintain: { discover: false, repos: [a] } })
		registerMaintainRunTools(server, deps)
		const tool = (server as unknown as {
			_registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> }>
		})._registeredTools["maintain_run"]
		expect(tool).toBeDefined()

		const reply = await tool!.handler({ all: true }, {})
		expect(reply.isError).toBeUndefined()
		expect(JSON.parse(reply.content[0]!.text).runs).toEqual([{ repo: a, runId: "run_1", status: "running" }])

		const refused = await tool!.handler({}, {})
		expect(refused.isError).toBe(true)
		expect(JSON.parse(refused.content[0]!.text).error).toMatch(/pass `all: true`/)
	})

	it("models: a role override reaches the workflow as its input-layer model + profile", { timeout: 30_000 }, async () => {
		const a = await makeRepo("a")
		const { deps, calls } = fakeDeps({ maintain: { discover: false, repos: [a] } })

		await runMaintainRun(
			{ all: true, models: { "review.small": { model: "claude-sonnet-5-5", profile: "team" }, "review.large": "claude-opus-5-5" } },
			deps,
		)

		expect(runInputs(calls)).toEqual([
			{
				repoRoot: a,
				applyMerged: false,
				applyReviewed: false,
				reviewModelSmall: "claude-sonnet-5-5",
				reviewProfileSmall: "team",
				reviewModelLarge: "claude-opus-5-5",
			},
		])
	})

	it("starts every run in the `maintain` concurrency group: default limit 2, the rest come back queued", { timeout: 30_000 }, async () => {
		const repos = [await makeRepo("a"), await makeRepo("b"), await makeRepo("c")]
		const { deps, calls } = fakeDeps({ maintain: { discover: false, repos } })

		const res = await runMaintainRun({ all: true }, deps)

		const starts = calls.filter(c => c.name === "workflow_run_file")
		expect(starts.map(c => [c.inputs["concurrencyGroup"], c.inputs["concurrencyLimit"]])).toEqual([
			["maintain", 2],
			["maintain", 2],
			["maintain", 2],
		])
		expect(res.concurrency).toBe(2)
		expect(res.runs.map(r => [r.runId, r.status])).toEqual([
			["run_1", "running"],
			["run_2", "running"],
			["run_3", "queued"],
		])
	})

	describe("supervisor", () => {
		const supervisors = (calls: Call[]) =>
			calls.filter(c => c.name === "workflow_run_file").map(c => c.inputs["supervisorSessionId"])
		const holders = (rows: Partial<SessionDescriptor>[]) => ({ list: () => rows as SessionDescriptor[] })

		it("starts the permanent agent once, on the configured model and profile, and nests every run under it", { timeout: 30_000 }, async () => {
			const a = await makeRepo("a")
			const b = await makeRepo("b")
			const { deps, calls } = fakeDeps({})
			deps.sessions = holders([
				{ id: "sess_dead", operatorLabel: "repo-maintenance", status: "exited" },
				{ id: "sess_child", operatorLabel: "repo-maintenance", status: "running", parentSessionId: "sess_x" },
			])

			const res = await runMaintainRun({ repos: [a, b] }, deps)

			const starts = calls.filter(c => c.name === "agent_start")
			expect(starts.map(c => c.inputs)).toEqual([
				{
					harness: "claude-code",
					model: "model-x",
					access: { profileRef: "sub-x" },
					agentPath: "/apps/repo-maintenance/.agentproto/agents/repo-maintenance/AGENT.md",
					label: "repo-maintenance",
					exclusiveLabel: true,
					keepAlive: true,
				},
			])
			expect(supervisors(calls)).toEqual(["sess_started", "sess_started"])
			expect(res.supervisorSessionId).toBe("sess_started")
		})

		it("reuses the live agent, and an explicit supervisorSessionId wins over it", { timeout: 30_000 }, async () => {
			const a = await makeRepo("a")
			const { deps, calls } = fakeDeps({})
			deps.sessions = holders([{ id: "sess_live", operatorLabel: "repo-maintenance", status: "running" }])

			await runMaintainRun({ repos: [a] }, deps)
			await runMaintainRun({ repos: [a], supervisorSessionId: "sess_given" }, deps)

			expect(calls.some(c => c.name === "agent_start")).toBe(false)
			expect(supervisors(calls)).toEqual(["sess_live", "sess_given"])
		})

		it("still starts the runs, and says why, when the agent cannot start", { timeout: 30_000 }, async () => {
			const a = await makeRepo("a")
			const { deps, calls } = fakeDeps({}, { agentError: "no such profile" })

			const res = await runMaintainRun({ repos: [a] }, deps)

			expect(supervisors(calls)).toEqual([undefined])
			expect(res.runs[0]?.runId).toBe("run_1")
			expect(res.supervisorError).toBe("no such profile")
		})
	})

	it("maintain.concurrency sets the limit", { timeout: 30_000 }, async () => {
		const a = await makeRepo("a")
		const { deps, calls } = fakeDeps({ maintain: { discover: false, repos: [a], concurrency: 5 } })
		const res = await runMaintainRun({ all: true }, deps)
		expect(calls.find(c => c.name === "workflow_run_file")?.inputs["concurrencyLimit"]).toBe(5)
		expect(res.concurrency).toBe(5)
	})

	it("says per repo when the repo's agentproto.json pin masks the requested reviewPreset", { timeout: 30_000 }, async () => {
		const pinned = await makeRepo("pinned")
		const plain = await makeRepo("plain")
		const pin = "opencode-go/deepseek-v4.1-flash"
		await writeFile(join(pinned, "agentproto.json"), JSON.stringify({ models: { "review.small": pin, "review.large": pin } }))
		const { deps } = fakeDeps({ maintain: { discover: false, repos: [pinned, plain] } })

		const res = await runMaintainRun({ all: true, reviewPreset: "sonnet" }, deps)

		const byRepo = new Map(res.runs.map(r => [r.repo, r]))
		expect(byRepo.get(pinned)?.presetShadowed).toEqual([
			{ role: "review.small", preset: "sonnet", presetModel: "claude-sonnet-5-5", model: pin, source: "workspace" },
			{ role: "review.large", preset: "sonnet", presetModel: "claude-sonnet-5-5", model: pin, source: "workspace" },
		])
		expect(byRepo.get(plain)?.presetShadowed).toBeUndefined()

		// An explicit `models` override wins over the pin: nothing is masked silently any more.
		const { deps: deps2, calls } = fakeDeps({ maintain: { discover: false, repos: [pinned] } })
		const res2 = await runMaintainRun({ all: true, reviewPreset: "sonnet", models: { "review.small": "claude-sonnet-5-5" } }, deps2)
		expect(res2.runs[0]?.presetShadowed?.map(x => x.role)).toEqual(["review.large"])
		expect(runInputs(calls)[0]?.["reviewModelSmall"]).toBe("claude-sonnet-5-5")
	})

	it("rejects a `models` role the workflow does not resolve", async () => {
		const server = new McpServer({ name: "t", version: "0" })
		const { deps } = fakeDeps({})
		registerMaintainRunTools(server, deps)
		const tool = (server as unknown as {
			_registeredTools: Record<string, { inputSchema?: { safeParse: (v: unknown) => { success: boolean } } }>
		})._registeredTools["maintain_run"]
		const parsed = tool?.inputSchema?.safeParse({ all: true, models: { "judge.session": "x" } })
		expect(parsed?.success).toBe(false)
	})
})
