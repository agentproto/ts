/**
 * Reviving a stopped conversation for an approval's answer: same conversation or nothing.
 * Three restarts are tried (in place, a real resume under a new id, a blank fallback) and the rows
 * that must be refused before anything launches.
 */

import { beforeEach, describe, expect, it, vi } from "vitest"

const restart = vi.fn()
vi.mock("../../lifecycle/restart-core.js", () => ({ restartPreferInPlace: (...args: unknown[]) => restart(...args) }))

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ContinuityLostError } from "../resumption/continuity-error.js"
import { continuityRefusal, reviveWithContinuity } from "../resumption/continuity-restart.js"
import type { SessionDescriptor } from "../../sessions/types.js"

const row = (over: Partial<SessionDescriptor> = {}): SessionDescriptor =>
  ({ id: "sess_a", kind: "agent-cli", status: "exited", adapterSlug: "claude-code", adapterSessionId: "conv_1", resumable: true, cwd: "/work", ...over }) as SessionDescriptor

const deps = (rows: SessionDescriptor[]) => ({
  sessions: { get: (id: string) => rows.find(r => r.id === id) } as never,
  resolveAgentAdapter: (() => undefined) as never,
})

beforeEach(() => restart.mockReset())

describe("continuityRefusal (before anything launches)", () => {
  it.each([
    ["gone", undefined, "the session is gone"],
    ["external", row({ kind: "external" }), "no process"],
    ["closed on purpose", row({ endedReason: "operator-stopped" }), "retired"],
    ["archived", row({ archived: true }), "retired"],
    ["superseded", row({ continuedTo: "sess_b" }), "retired"],
    ["stopped by a spent budget", row({ endedReason: "cost-cap-exceeded" }), "limit or a policy"],
    ["stopped by a full context window", row({ endedReason: "context-hard-stop" }), "limit or a policy"],
    ["no stored conversation", row({ adapterSessionId: undefined }), "no stored conversation"],
    // In place the row would start blank under its old id: the same id proves nothing about the conversation.
    ["adapter cannot load it again, though the row is eligible in place", row({ resumable: false }), "cannot load"],
  ])("%s is refused", (_name, desc, why) => {
    expect(continuityRefusal(desc)).toContain(why)
  })

  it("a stopped row with a conversation id the adapter restores is allowed", () => {
    expect(continuityRefusal(row())).toBeUndefined()
  })
})

describe("a full descriptor (cwd set, eligible in place) with no conversation to load: no launch, no message", () => {
  it.each([
    ["resumable: false", row({ resumable: false }), /cannot load/],
    ["a private-home adapter whose home is missing", row({ adapterSlug: "hermes", resumable: false, adapterConfigDir: undefined }), /cannot load/],
    ["no stored conversation id", row({ adapterSessionId: undefined }), /no stored conversation/],
  ])("%s", async (_name, desc, why) => {
    expect(desc.cwd).toBe("/work")
    await expect(reviveWithContinuity(deps([desc]), "sess_a")).rejects.toThrow(why)
    expect(restart).not.toHaveBeenCalled()
  })

  it("the same descriptor with a restorable conversation is revived in place", async () => {
    restart.mockResolvedValue({ desc: row({ status: "running" }), sameId: true, resumedFrom: "sess_a", resumeVia: "in-place" })
    expect(await reviveWithContinuity(deps([row()]), "sess_a")).toBe("sess_a")
  })

  it("a private home lost during the launch is refused even though `resumable` stays true, with the typed error", async () => {
    restart.mockResolvedValue({ desc: row({ status: "running", adapterSlug: "hermes", resumable: true, adapterConfigDir: undefined }), sameId: true, resumedFrom: "sess_a", resumeVia: "in-place" })
    const dir = mkdtempSync(join(tmpdir(), "hermes-home-"))
    writeFileSync(join(dir, ".agentproto-hermes-home.json"), "")
    const ok = row({ adapterSlug: "hermes", adapterConfigDir: dir })
    const err = await reviveWithContinuity(deps([ok]), "sess_a").catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ContinuityLostError)
    expect((err as ContinuityLostError).launched).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  })

  it("a launch that comes back blank under the old id is refused after the fact", async () => {
    restart.mockResolvedValue({ desc: row({ status: "running", resumable: false }), sameId: true, resumedFrom: "sess_a", resumeVia: "in-place" })
    await expect(reviveWithContinuity(deps([row()]), "sess_a")).rejects.toThrow(/without its conversation/)
  })
})

describe("reviveWithContinuity", () => {
  it("restarts in place: the same id, one launch", async () => {
    restart.mockResolvedValue({ desc: row({ status: "running" }), sameId: true, resumedFrom: "sess_a", resumeVia: "in-place" })
    expect(await reviveWithContinuity(deps([row()]), "sess_a")).toBe("sess_a")
    expect(restart).toHaveBeenCalledTimes(1)
    expect(restart.mock.calls[0]![3]).toMatchObject({ allowDeliberateEnd: false, forceAgentResume: true })
  })

  it("a real resume under a new id returns the new id", async () => {
    restart.mockResolvedValue({ desc: row({ id: "sess_new", status: "running" }), sameId: false, resumedFrom: "sess_a", resumeVia: "acp" })
    expect(await reviveWithContinuity(deps([row()]), "sess_a")).toBe("sess_new")
  })

  it("a blank fallback is refused: nothing may be sent to it", async () => {
    restart.mockResolvedValue({ desc: row({ id: "sess_new", status: "running" }), sameId: false, resumedFrom: "sess_a", resumeVia: "fresh", resumeFallback: true })
    await expect(reviveWithContinuity(deps([row()]), "sess_a")).rejects.toThrow(/without its conversation/)
  })

  it("a row that cannot be loaded again is refused before any launch", async () => {
    await expect(reviveWithContinuity(deps([row({ resumable: false })]), "sess_a")).rejects.toThrow(/not revived/)
    await expect(reviveWithContinuity(deps([row({ endedReason: "operator-stopped" })]), "sess_a")).rejects.toThrow(/not revived/)
    expect(restart).not.toHaveBeenCalled()
  })
})
