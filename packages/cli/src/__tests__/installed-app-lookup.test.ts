/**
 * `agentproto maintain` / `steward` resolve their app from the daemon's
 * installed registry (`app_list`), not from a bundled `@agentproto/apps`
 * folder. They never call `app_install`, and a missing app is an accurate
 * install-required error with no workflow run.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const REPO_MAINT_DIR = "/state/apps/repo-maintenance"
const STEWARD_DIR = "/state/apps/session-steward"

let apps: Array<{ appId: string; dir: string }> = []
const calls: Array<{ name: string; args: Record<string, unknown> }> = []

vi.mock("../commands/workflow.js", async importOriginal => {
	const orig = await importOriginal<typeof import("../commands/workflow.js")>()
	return {
		...orig,
		withDaemon: vi.fn(async () => ({ ok: true, endpoint: { url: "http://127.0.0.1:9" } })),
		mcpToolCall: vi.fn(async (_endpoint: unknown, name: string, args: Record<string, unknown>) => {
			calls.push({ name, args })
			if (name === "app_list") return apps
			if (name === "workflow_run_file") return { runId: "run_1", status: "running" }
			return {}
		}),
	}
})

const { runMaintain } = await import("../commands/maintain.js")
const { runSteward } = await import("../commands/steward.js")

let home: string
const originalHome = process.env.HOME
let err: string[]
let out: string[]

beforeEach(async () => {
	calls.length = 0
	apps = [
		{ appId: "@agentproto/repo-maintenance", dir: REPO_MAINT_DIR },
		{ appId: "@agentproto/session-steward", dir: STEWARD_DIR },
	]
	err = []
	out = []
	home = await mkdtemp(join(tmpdir(), "installed-app-lookup-"))
	process.env.HOME = home
	vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
		out.push(String(chunk))
		return true
	})
	vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
		err.push(String(chunk))
		return true
	})
})

afterEach(async () => {
	vi.restoreAllMocks()
	process.env.HOME = originalHome
	await rm(home, { recursive: true, force: true })
})

describe("maintain resolves the installed repo-maintenance app", () => {
	it("reads app_list and runs the workflow from the installed dir without installing", async () => {
		expect(await runMaintain(["--repo", process.cwd()])).toBe(0)
		expect(calls.map(c => c.name)).toEqual(["app_list", "workflow_run_file"])
		expect(calls.some(c => c.name === "app_install")).toBe(false)
		const run = calls.find(c => c.name === "workflow_run_file")!
		expect(run.args.path).toBe(join(REPO_MAINT_DIR, ".agentproto", "workflows", "maintain", "WORKFLOW.md"))
	})

	it("fails with an accurate install-required message and starts nothing when absent", async () => {
		apps = []
		expect(await runMaintain(["--repo", process.cwd()])).toBe(1)
		expect(calls.map(c => c.name)).toEqual(["app_list"])
		expect(err.join("")).toContain('app "@agentproto/repo-maintenance" is not installed')
		expect(err.join("")).toContain("does not auto-install")
	})
})

describe("steward resolves the installed session-steward app", () => {
	it("reads app_list and runs classify from the installed dir without installing", async () => {
		expect(await runSteward(["--no-wait"])).toBe(0)
		expect(calls.map(c => c.name)).toEqual(["app_list", "workflow_run_file"])
		expect(calls.some(c => c.name === "app_install")).toBe(false)
		const run = calls.find(c => c.name === "workflow_run_file")!
		expect(run.args.path).toBe(join(STEWARD_DIR, ".agentproto", "workflows", "session-steward-classify", "WORKFLOW.md"))
	})

	it("fails with an accurate install-required message and starts nothing when absent", async () => {
		apps = []
		expect(await runSteward(["--no-wait"])).toBe(1)
		expect(calls.map(c => c.name)).toEqual(["app_list"])
		expect(err.join("")).toContain('app "@agentproto/session-steward" is not installed')
	})
})
