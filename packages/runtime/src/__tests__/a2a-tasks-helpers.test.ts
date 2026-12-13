/**
 * Direct tests for pure helpers of a2a-tasks.ts that the HTTP ingress tests
 * only reach indirectly: version negotiation, skill exposure, the run and
 * workflow → task builders, the app artifact mapping and the tool-result
 * unwrapper.
 */
import { describe, expect, it } from "vitest"

import {
  A2A_PROTOCOL_VERSION,
  JSON_RPC_ERROR,
  RpcFailure,
  buildTask,
  buildWorkflowTask,
  mapAppArtifact,
  negotiateVersion,
  resolveExposedSkill,
  unwrapToolResult,
  type A2aLedgerEntry,
} from "../messaging/a2a-tasks.js"

const entry: A2aLedgerEntry = {
  taskId: "t1",
  appId: "@test/app",
  contextId: "c1",
  skill: "writer",
  createdAt: "2026-01-01T00:00:00.000Z",
}

function ids(): () => string {
  let n = 0
  return () => `m${++n}`
}

describe("negotiateVersion", () => {
  it("defaults to 1.0", () => {
    expect(A2A_PROTOCOL_VERSION).toBe("1.0")
    expect(negotiateVersion(undefined, null)).toEqual({ version: "1.0", supported: true })
    expect(negotiateVersion("  ", "")).toEqual({ version: "1.0", supported: true })
  })
  it("prefers the header over the query", () => {
    expect(negotiateVersion("0.3", "1.0")).toEqual({ version: "0.3", supported: false })
    expect(negotiateVersion(undefined, " 1.0 ")).toEqual({ version: "1.0", supported: true })
    expect(negotiateVersion(undefined, "2.0")).toEqual({ version: "2.0", supported: false })
  })
})

describe("JSON-RPC errors", () => {
  it("RpcFailure carries its code and message", () => {
    const err = new RpcFailure(JSON_RPC_ERROR.taskNotFound, "no task")
    expect(err).toBeInstanceOf(Error)
    expect(err.code).toBe(-32001)
    expect(err.message).toBe("no task")
    expect(JSON_RPC_ERROR.versionNotSupported).toBe(-32009)
  })
})

describe("resolveExposedSkill", () => {
  const handle = { exposes: { agents: ["writer"], workflows: ["publish"] } }
  it("resolves agents first, then workflows", () => {
    expect(resolveExposedSkill(handle, "writer")).toEqual({ kind: "agent", id: "writer" })
    expect(resolveExposedSkill(handle, "publish")).toEqual({ kind: "workflow", id: "publish" })
  })
  it("exposes nothing by default", () => {
    expect(resolveExposedSkill(handle, "other")).toBeUndefined()
    expect(resolveExposedSkill({}, "writer")).toBeUndefined()
  })
})

describe("buildTask", () => {
  it("a submitted run has no message and no artifacts", () => {
    const task = buildTask({ entry, run: { appRunId: "r1", status: "running" }, newId: ids() })
    expect(task).toEqual({
      id: "t1",
      contextId: "c1",
      status: { state: "TASK_STATE_SUBMITTED", timestamp: entry.createdAt },
      metadata: { appId: "@test/app", skill: "writer" },
    })
  })

  it("a succeeded run carries one agent output as message and artifact", () => {
    const task = buildTask({
      entry,
      run: { appRunId: "r1", status: "succeeded", endedAt: "2026-01-01T01:00:00.000Z" },
      agentOutputs: [{ agentId: "writer", text: "done" }],
      newId: ids(),
    })
    expect(task.status.state).toBe("TASK_STATE_COMPLETED")
    expect(task.status.timestamp).toBe("2026-01-01T01:00:00.000Z")
    expect(task.status.message).toEqual({
      messageId: "m1",
      role: "ROLE_AGENT",
      parts: [{ text: "done" }],
      taskId: "t1",
      contextId: "c1",
    })
    expect(task.artifacts).toEqual([{ artifactId: "agent-output-writer", name: "writer", parts: [{ text: "done" }] }])
  })

  it("several outputs are labelled by agent in the message", () => {
    const task = buildTask({
      entry,
      run: { appRunId: "r1", status: "succeeded" },
      agentOutputs: [
        { agentId: "a", text: "one" },
        { agentId: "b", text: "two" },
      ],
      newId: ids(),
    })
    expect(task.status.message?.parts).toEqual([{ text: "[a]\none\n\n[b]\ntwo" }])
    expect(task.artifacts).toHaveLength(2)
  })

  it("a failed run carries its error and drops outputs", () => {
    const task = buildTask({
      entry,
      run: { appRunId: "r1", status: "failed", error: "boom" },
      agentOutputs: [{ agentId: "writer", text: "ignored" }],
      newId: ids(),
    })
    expect(task.status.state).toBe("TASK_STATE_FAILED")
    expect(task.status.message?.parts).toEqual([{ text: "boom" }])
    expect(task.artifacts).toBeUndefined()
  })

  it("a running run whose session turn errored fails with the turn error and its activity time", () => {
    const task = buildTask({
      entry,
      run: {
        appRunId: "r1",
        status: "running",
        sessions: [
          {
            agentId: "writer",
            descriptor: {
              status: "running",
              turnsCompleted: 1,
              lastTurnReason: "error",
              lastTurnErrorMessage: "rate limited",
              lastActivityAt: "2026-01-01T00:30:00.000Z",
            },
          },
        ],
      },
      newId: ids(),
    })
    expect(task.status.state).toBe("TASK_STATE_FAILED")
    expect(task.status.message?.parts).toEqual([{ text: "rate limited" }])
    expect(task.status.timestamp).toBe("2026-01-01T00:30:00.000Z")
  })

  it("a turn error without a message reads 'agent turn failed'", () => {
    const task = buildTask({
      entry,
      run: {
        appRunId: "r1",
        status: "running",
        sessions: [{ agentId: "w", descriptor: { status: "exited", lastTurnErroredAt: "2026-01-01T00:10:00.000Z" } }],
      },
      newId: ids(),
    })
    expect(task.status.message?.parts).toEqual([{ text: "agent turn failed" }])
  })

  it("appends extra artifacts after the agent outputs on completion", () => {
    const task = buildTask({
      entry,
      run: { appRunId: "r1", status: "succeeded" },
      artifacts: [{ artifactId: "app-artifact", parts: [{ text: "x" }] }],
      newId: ids(),
    })
    expect(task.artifacts).toEqual([{ artifactId: "app-artifact", parts: [{ text: "x" }] }])
    expect(task.status.message).toBeUndefined()
  })
})

describe("buildWorkflowTask", () => {
  it("a done run with an object output carries a data artifact", () => {
    const task = buildWorkflowTask({
      entry,
      run: { status: "done", output: { a: 1 }, endedAt: "2026-01-01T02:00:00.000Z" },
      newId: ids(),
    })
    expect(task.status).toEqual({ state: "TASK_STATE_COMPLETED", timestamp: "2026-01-01T02:00:00.000Z" })
    expect(task.artifacts).toEqual([{ artifactId: "output", name: "output", parts: [{ data: { a: 1 } }] }])
  })

  it("a done run with a scalar output carries a text artifact", () => {
    const task = buildWorkflowTask({ entry, run: { status: "done", output: 42 }, newId: ids() })
    expect(task.artifacts?.[0]?.parts).toEqual([{ text: "42" }])
  })

  it("a failed run carries the error, or a default text", () => {
    let task = buildWorkflowTask({ entry, run: { status: "failed", error: "bad step" }, newId: ids() })
    expect(task.status.state).toBe("TASK_STATE_FAILED")
    expect(task.status.message?.parts).toEqual([{ text: "bad step" }])
    task = buildWorkflowTask({ entry, run: { status: "failed" }, newId: ids() })
    expect(task.status.message?.parts).toEqual([{ text: "workflow failed" }])
  })

  it("falls back on updatedAt then the entry creation for the timestamp", () => {
    expect(
      buildWorkflowTask({ entry, run: { status: "running", updatedAt: "2026-01-01T00:05:00.000Z" }, newId: ids() }).status
        .timestamp,
    ).toBe("2026-01-01T00:05:00.000Z")
    const task = buildWorkflowTask({ entry, run: { status: "awaiting-approval" }, newId: ids() })
    expect(task.status).toEqual({ state: "TASK_STATE_INPUT_REQUIRED", timestamp: entry.createdAt })
  })
})

describe("mapAppArtifact", () => {
  it("returns nothing without html", () => {
    expect(mapAppArtifact({ title: "t" })).toEqual([])
  })
  it("encodes the html as a base64 file part", () => {
    expect(mapAppArtifact({ title: "My Board!", description: "d", html: "<p>hi</p>" })).toEqual([
      {
        artifactId: "app-artifact",
        name: "My Board!",
        description: "d",
        parts: [
          {
            raw: Buffer.from("<p>hi</p>", "utf8").toString("base64"),
            mediaType: "text/html",
            filename: "My-Board-.html",
          },
        ],
      },
    ])
  })
  it("names the file 'artifact' without a title", () => {
    const [artifact] = mapAppArtifact({ html: "" })
    expect(artifact?.name).toBeUndefined()
    expect(artifact?.parts[0]).toMatchObject({ filename: "artifact.html" })
  })
})

describe("unwrapToolResult", () => {
  it("parses a JSON text envelope", () => {
    expect(unwrapToolResult({ content: [{ type: "text", text: '{"a":1}' }] })).toEqual({
      ok: true,
      data: { a: 1 },
      text: '{"a":1}',
    })
  })
  it("flags isError and keeps non-JSON text", () => {
    expect(unwrapToolResult({ content: [{ type: "text", text: "nope" }], isError: true })).toEqual({
      ok: false,
      data: undefined,
      text: "nope",
    })
  })
  it("joins text parts and accepts a bare string", () => {
    expect(unwrapToolResult({ content: [{ text: '{"a":' }, { text: "2}" }, { type: "image" }] }).data).toEqual({ a: 2 })
    expect(unwrapToolResult('{"b":3}')).toEqual({ ok: true, data: { b: 3 }, text: '{"b":3}' })
  })
  it("ignores a JSON array or an empty envelope", () => {
    expect(unwrapToolResult({ content: [{ text: "[1,2]" }] }).data).toBeUndefined()
    expect(unwrapToolResult(null)).toEqual({ ok: true, data: undefined, text: "" })
  })
})
