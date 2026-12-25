/** The neutral result read from an MCP result, and its REST form. */

import { describe, expect, it } from "vitest"

import { errorKindOf, resultOfJob, resultOfMcp } from "../result/result.js"
import { restAnswerOf } from "../result/rest.js"

const text = (value: unknown, isError = false) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], ...(isError ? { isError: true } : {}) })
const paged = { name: "x_list", inputSchema: { type: "object", properties: { limit: { type: "integer" }, cursor: { type: "string" } } } }

describe("resultOfMcp", () => {
  it("reads a page only from a tool that takes a cursor, and keeps the tool's other fields", () => {
    expect(resultOfMcp(text({ items: [1], nextCursor: "c", total: 3 }), paged)).toEqual({ kind: "page", items: [1], nextCursor: "c", extra: { total: 3 } })
    expect(resultOfMcp(text({ jobs: [1, 2] }), paged)).toEqual({ kind: "page", items: [1, 2], extra: {} })
    expect(resultOfMcp(text({ items: [1], nextCursor: "c" }), { name: "y" })).toEqual({ kind: "value", value: { items: [1], nextCursor: "c" } })
    expect(resultOfMcp(text({ a: [1], b: [2] }), paged).kind).toBe("value")
  })

  it("reads the detach wrapper's result as a job, and nothing that only looks like it", () => {
    const detached = { detached: true, jobId: "tj_0123abcd", tool: "command_execute", startedAt: "2026-12-25T00:00:00.000Z", hint: "h" }
    expect(resultOfMcp(text(detached), { name: "command_execute" })).toEqual({ kind: "job", jobId: "tj_0123abcd", tool: "command_execute", startedAt: detached.startedAt })
    expect(resultOfMcp(text(detached), { name: "other" }).kind).toBe("value")
    expect(resultOfMcp(text({ ...detached, extra: 1 }), { name: "command_execute" }).kind).toBe("value")
  })

  it("reads an error's code from JSON, from the `failed [code]` text form, else tool_failed", () => {
    expect(resultOfMcp(text({ error: "tool_denied", message: "no", rule: "r" }, true), { name: "t" })).toEqual({ kind: "error", error: "refused", code: "tool_denied", message: "no", details: { rule: "r" } })
    expect(resultOfMcp(text("config_set failed [stale_revision]: changed", true), { name: "config_set" })).toMatchObject({ error: "conflict", code: "stale_revision", message: "changed" })
    expect(resultOfMcp(text("app_call failed [label-in-use]: taken", true), { name: "app_call" })).toMatchObject({ error: "conflict", code: "label-in-use", message: "taken" })
    expect(resultOfMcp(text("ENOENT: no such file", true), { name: "file_read" })).toMatchObject({ error: "failed", code: "tool_failed" })
  })
})

describe("errorKindOf", () => {
  it("sorts the existing codes into the five rows", () => {
    expect(["tool_denied", "identity_unverified", "caller_required", "tools_forbidden_credential", "approval_required"].map(errorKindOf)).toEqual(Array(5).fill("refused"))
    expect(["invalid_input", "invalid_value", "bad_request"].map(errorKindOf)).toEqual(Array(3).fill("invalid_input"))
    expect(["not_found", "tool_not_found", "no_such_session"].map(errorKindOf)).toEqual(Array(3).fill("not_found"))
    expect(["conflict", "stale_revision", "label_in_use", "tunnel_already_active"].map(errorKindOf)).toEqual(Array(4).fill("conflict"))
    expect(errorKindOf("tool_failed")).toBe("failed")
  })

  it("reads a code spelled with - as the same code spelled with _, and identity_* as a refusal", () => {
    const refusals = ["session-refused", "declaration-refused", "caller-mismatch", "caller-missing", "token-invalid", "identity_required", "workflow-not-allowed", "tools-forbidden-credential"]
    expect(refusals.map(errorKindOf)).toEqual(Array(refusals.length).fill("refused"))
    expect(["not-found", "invalid-reason", "label-in-use"].map(errorKindOf)).toEqual(["not_found", "invalid_input", "conflict"])
    expect(errorKindOf("workflow-failed")).toBe("failed")
  })

  it("gives each app_call code an explicit kind", () => {
    const kinds = {
      "caller-not-installed": "refused",
      "not-declared": "refused",
      "workflow-not-allowed": "refused",
      "workflow-not-exposed": "refused",
      "provider-not-installed": "not_found",
      "version-mismatch": "conflict",
      "host-too-old": "conflict",
      "data-unavailable": "failed",
      "workflow-failed": "failed",
      timeout: "failed",
      "not-enabled": "failed",
    }
    expect(Object.fromEntries(Object.keys(kinds).map(code => [code, errorKindOf(code)]))).toEqual(kinds)
  })

  it("answers an app_call refusal (errorCode session-refused) 403, keeping the code as the tool spelled it", () => {
    const answer = restAnswerOf(resultOfMcp(text({ error: "tool \"app_call\" is refused", errorCode: "session-refused" }, true), { name: "app_call" }))
    expect(answer).toEqual({ status: 403, body: { error: "session-refused", message: 'tool "app_call" is refused' } })
  })
})

describe("the REST form, pinned against the raw MCP result", () => {
  it("a value is { result }, a page is its items and fields, a detached call is 202 with its Location", () => {
    expect(restAnswerOf(resultOfMcp({ structuredContent: { a: 1 } }, { name: "t" }))).toEqual({ status: 200, body: { result: { a: 1 } } })
    expect(restAnswerOf(resultOfMcp(text("plain"), { name: "t" }))).toEqual({ status: 200, body: { result: "plain" } })
    expect(restAnswerOf(resultOfMcp(text({ roles: [{ id: "r" }], nextCursor: "n", total: 2 }), paged))).toEqual({ status: 200, body: { total: 2, items: [{ id: "r" }], nextCursor: "n" } })
    const detached = text({ detached: true, jobId: "tj_0123abcd", tool: "command_execute", hint: "h" })
    expect(restAnswerOf(resultOfMcp(detached, { name: "command_execute" }))).toEqual({
      status: 202,
      headers: { location: "/tools/jobs/tj_0123abcd" },
      body: { jobId: "tj_0123abcd", tool: "command_execute", status: "running", location: "/tools/jobs/tj_0123abcd" },
    })
  })

  it("a job location carries the caller claim it is given, so following it reads the job as the same caller", () => {
    const job = resultOfMcp(text({ detached: true, jobId: "tj_0123abcd", tool: "command_execute" }), { name: "command_execute" })
    const answer = restAnswerOf(job, { callerSessionId: "sess_1 2" })
    expect(answer.headers?.location).toBe("/tools/jobs/tj_0123abcd?callerSessionId=sess_1%202")
    expect(answer.body.location).toBe(answer.headers?.location)
  })
})

describe("resultOfJob and the REST form", () => {
  it("a running job is 202 with its Location, a done one is its tool's result, a failed one is 500", () => {
    const running = restAnswerOf(resultOfJob({ id: "tj_0123abcd", status: "running", tool: "x_list", startedAt: "s" }, () => paged.inputSchema))
    expect(running).toMatchObject({ status: 202, headers: { location: "/tools/jobs/tj_0123abcd" }, body: { jobId: "tj_0123abcd", status: "running" } })
    const done = restAnswerOf(resultOfJob({ id: "tj_0123abcd", status: "done", tool: "x_list", result: text({ items: [1] }) }, () => paged.inputSchema))
    expect(done).toEqual({ status: 200, body: { items: [1] } })
    const failed = restAnswerOf(resultOfJob({ id: "tj_0123abcd", status: "failed", tool: "x_list", error: "boom" }, () => undefined))
    expect(failed).toMatchObject({ status: 500, body: { error: "tool_failed", message: "boom" } })
    expect(restAnswerOf(resultOfJob({ id: "tj_0123abcd", status: "cancelled", tool: "x" }, () => undefined)).body.error).toBe("job_cancelled")
  })
})
