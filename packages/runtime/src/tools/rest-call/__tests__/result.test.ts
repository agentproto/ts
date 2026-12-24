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
