/**
 * `startFromFile({ concurrency })`: at most `limit` runs of a group execute at
 * once; the others are created at once with status `queued` (runId returned,
 * no `run.started` event, no step run) and start oldest first as running ones
 * end. A queued run can be cancelled without ever starting, and a daemon
 * restart fails a run that was still queued.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { z } from "zod"
import { defineTool } from "@agentproto/tool"
import { defineDriver, implementTool } from "@agentproto/driver"
import { compileWorkflow } from "@agentproto/workflow-runtime"
import { createWorkflowRunner, type WorkflowRun } from "../orchestration/workflow-runner.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import type { SessionsRegistry } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

const liveRunners: Array<ReturnType<typeof createWorkflowRunner>> = []

describe("workflow runner concurrency groups", () => {
	let tmpDir: string
	let persistPath: string
	let runsRoot: string
	/** One pending release per started `demo.block` step, in start order. */
	let releases: Array<() => void>
	let started: string[]

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "wf-concurrency-"))
		persistPath = join(tmpDir, "workflow-runs.json")
		runsRoot = join(tmpDir, "runs")
		releases = []
		started = []
	})

	afterEach(async () => {
		for (const release of releases.splice(0)) release()
		await Promise.all(liveRunners.splice(0).map(r => r.dispose()))
		rmSync(tmpDir, { recursive: true, force: true })
	})

	function makeRunner(): ReturnType<typeof createWorkflowRunner> {
		const blockTool = defineTool({
			id: "demo.block",
			description: "Resolves only when the test releases it.",
			inputSchema: z.object({ name: z.string() }),
			outputSchema: z.unknown(),
		})
		const driver = defineDriver({
			id: "demo-block-driver",
			name: "Demo block driver",
			description: "Blocks until released.",
			kind: "builtin",
			implements: [{ tool: blockTool.id, version: "0.1.0" }],
			implementations: [
				implementTool(blockTool, ({ input }) => {
					started.push(input.name)
					return new Promise(resolve => releases.push(() => resolve({ ok: true })))
				}),
			],
		})
		const runner = createWorkflowRunner({
			registry: {} as unknown as SessionsRegistry,
			sessionEvents: createSessionEventBus(),
			resolveAgentAdapter: (async () => {
				throw new Error("no agent step here")
			}) as unknown as AgentAdapterResolver,
			persist: true,
			persistPath,
			runsRoot,
			compileWorkflow: handle => compileWorkflow(handle, { tools: { "demo.block": blockTool }, candidates: [driver] }),
		})
		liveRunners.push(runner)
		return runner
	}

	function writeWorkflow(): string {
		const path = join(tmpDir, "WORKFLOW.md")
		writeFileSync(
			path,
			`---
name: Blocker
id: blocker
description: One step that waits for the test.
version: 1.0.0
inputs:
  type: object
  properties:
    name: { type: string }
outputs: {}
steps:
  - id: block
    kind: tool
    tool: demo.block
    inputs:
      name: $input.name
---
`,
			"utf8",
		)
		return path
	}

	async function until(cond: () => boolean): Promise<void> {
		for (let i = 0; i < 300 && !cond(); i++) await new Promise(res => setTimeout(res, 10))
		expect(cond()).toBe(true)
	}

	const statusOf = (runner: ReturnType<typeof createWorkflowRunner>, run: WorkflowRun) => runner.status(run.runId)?.status

	it("runs at most `limit` at once; the rest are queued and start oldest first", async () => {
		const runner = makeRunner()
		const path = writeWorkflow()
		const concurrency = { group: "maintain", limit: 2 }
		const runs: WorkflowRun[] = []
		for (const name of ["a", "b", "c", "d"]) runs.push(await runner.startFromFile({ path, input: { name }, concurrency }))

		expect(runs.map(r => r.status)).toEqual(["running", "running", "queued", "queued"])
		await until(() => started.length === 2)
		expect(started).toEqual(["a", "b"])
		expect(runner.events(runs[2]!.runId)?.map(e => e.type)).toEqual(["run.created"])

		releases.shift()!()
		await until(() => statusOf(runner, runs[0]!) === "done")
		await until(() => started.length === 3)
		expect(started).toEqual(["a", "b", "c"])
		expect(statusOf(runner, runs[2]!)).toBe("running")
		expect(statusOf(runner, runs[3]!)).toBe("queued")
		expect(runner.events(runs[2]!.runId)?.map(e => e.type).slice(0, 2)).toEqual(["run.created", "run.started"])

		for (let i = 0; i < 3; i++) {
			await until(() => releases.length > 0)
			releases.shift()!()
		}
		await until(() => runs.every(r => statusOf(runner, r) === "done"))
		expect(started).toEqual(["a", "b", "c", "d"])
	})

	it("without `concurrency` every run starts at once (unchanged)", async () => {
		const runner = makeRunner()
		const path = writeWorkflow()
		const runs = [
			await runner.startFromFile({ path, input: { name: "a" } }),
			await runner.startFromFile({ path, input: { name: "b" } }),
			await runner.startFromFile({ path, input: { name: "c" } }),
		]
		expect(runs.map(r => r.status)).toEqual(["running", "running", "running"])
		await until(() => started.length === 3)
	})

	it("cancelling a queued run ends it without ever starting it, and frees its place", async () => {
		const runner = makeRunner()
		const path = writeWorkflow()
		const concurrency = { group: "g", limit: 1 }
		const first = await runner.startFromFile({ path, input: { name: "a" }, concurrency })
		const second = await runner.startFromFile({ path, input: { name: "b" }, concurrency })
		const third = await runner.startFromFile({ path, input: { name: "c" }, concurrency })
		expect([first.status, second.status, third.status]).toEqual(["running", "queued", "queued"])

		runner.cancel(second.runId)
		expect(statusOf(runner, second)).toBe("cancelled")
		expect(runner.events(second.runId)?.map(e => e.type)).toEqual(["run.created", "run.cancelled"])

		await until(() => releases.length === 1)
		releases.shift()!()
		await until(() => started.length === 2)
		expect(started).toEqual(["a", "c"])
		expect(statusOf(runner, second)).toBe("cancelled")
	})

	it("a retry keeps its run's concurrency group: it waits queued while the group is full", async () => {
		const runner = makeRunner()
		const path = writeWorkflow()
		const concurrency = { group: "g", limit: 1 }
		const first = await runner.startFromFile({ path, input: { name: "a" }, concurrency })
		const second = await runner.startFromFile({ path, input: { name: "b" }, concurrency })
		runner.cancel(second.runId)

		const res = await runner.retry(second.runId)
		expect(res.ok).toBe(true)
		if (!res.ok) return
		expect(res.run.status).toBe("queued")
		expect(res.run.concurrency).toEqual({ group: "g", limit: 1 })
		expect(runner.events(res.run.runId)?.map(e => e.type)).toEqual(["run.created"])

		await until(() => releases.length === 1)
		releases.shift()!()
		await until(() => statusOf(runner, first) === "done")
		await until(() => started.length === 2)
		expect(started).toEqual(["a", "b"])
		expect(statusOf(runner, res.run)).toBe("running")
	})

	it("a daemon restart fails a run that was still queued", async () => {
		const runner = makeRunner()
		const path = writeWorkflow()
		const concurrency = { group: "g", limit: 1 }
		await runner.startFromFile({ path, input: { name: "a" }, concurrency })
		const queued = await runner.startFromFile({ path, input: { name: "b" }, concurrency })
		await runner.flush()

		const restarted = makeRunner()
		const after = restarted.status(queued.runId)
		expect(after?.status).toBe("failed")
		expect(after?.errorCode).toBe("host-interrupted")
		expect(after?.error).toContain("queued")
	})
})
