import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  RunRecordError,
  addRunArtifact,
  createRunRecord,
  listChildRunRecords,
  readRunRecord,
  runRecordPath,
  updateRunRecord,
  validateRunRecord,
} from "../index.js"

const root = () => mkdtempSync(join(tmpdir(), "run-record-"))
const base = { kind: "app", ref: { id: "@acme/app", version: "1.0.0" }, input: { n: 1 }, hostId: "host-1" } as const

async function code(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p
  } catch (e) {
    return e instanceof RunRecordError ? e.code : "other"
  }
  return undefined
}

describe("run record store", () => {
  it("round-trips a created record at <runsRoot>/<runId>/run.json", async () => {
    const r = root()
    const rec = await createRunRecord(r, { ...base, runId: "run-a" })
    expect(rec).toMatchObject({ runId: "run-a", rootRunId: "run-a", status: "pending", steps: [], artifacts: [] })
    expect(runRecordPath(r, "run-a")).toBe(join(r, "run-a", "run.json"))
    expect(await readRunRecord(r, "run-a")).toEqual(rec)
    expect(await readRunRecord(r, "missing")).toBeUndefined()
  })

  it("writes atomically: no temp file is left behind and the file is whole JSON", async () => {
    const r = root()
    await createRunRecord(r, { ...base, runId: "run-a" })
    await updateRunRecord(r, "run-a", { status: "running" })
    expect(readdirSync(join(r, "run-a")).filter((f) => f.includes("tmp") || f.endsWith(".tmp"))).toEqual([])
    expect(await readRunRecord(r, "run-a")).toMatchObject({ status: "running" })
  })

  it("rejects a corrupted or invalid file on read", async () => {
    const r = root()
    await createRunRecord(r, { ...base, runId: "run-a" })
    writeFileSync(runRecordPath(r, "run-a"), "{ not json")
    expect(await code(readRunRecord(r, "run-a"))).toBe("invalid-record")
    writeFileSync(runRecordPath(r, "run-a"), JSON.stringify({ runId: "run-a", kind: "nope" }))
    expect(await code(readRunRecord(r, "run-a"))).toBe("invalid-record")
    expect(await code(readRunRecord(r, "../escape"))).toBe("invalid-run-id")
  })

  it("rejects a record filed under another runId", async () => {
    const r = root()
    const rec = await createRunRecord(r, { ...base, runId: "run-a" })
    mkdirSync(join(r, "run-b"))
    writeFileSync(runRecordPath(r, "run-b"), JSON.stringify(rec))
    expect(await code(readRunRecord(r, "run-b"))).toBe("invalid-record")
  })

  it("stores an undefined input as null so the record reads back", async () => {
    const r = root()
    await createRunRecord(r, { ...base, runId: "run-a", input: undefined })
    expect((await readRunRecord(r, "run-a"))?.input).toBeNull()
  })

  it("refuses to create an existing run", async () => {
    const r = root()
    await createRunRecord(r, { ...base, runId: "run-a" })
    expect(await code(createRunRecord(r, { ...base, runId: "run-a" }))).toBe("already-exists")
  })
})

describe("run record state machine", () => {
  it("follows legal transitions and stamps timestamps", async () => {
    const r = root()
    await createRunRecord(r, { ...base, runId: "run-a" })
    const running = await updateRunRecord(r, "run-a", { status: "running" })
    expect(running.startedAt).toBeDefined()
    const suspended = await updateRunRecord(r, "run-a", { status: "suspended" })
    expect(suspended.endedAt).toBeUndefined()
    const resumed = await updateRunRecord(r, "run-a", { status: "running" })
    expect(resumed.startedAt).toBe(running.startedAt)
    const done = await updateRunRecord(r, "run-a", { status: "succeeded", output: { ok: true } })
    expect(done).toMatchObject({ status: "succeeded", output: { ok: true } })
    expect(done.endedAt).toBeDefined()
  })

  it("allows a pending run to be cancelled", async () => {
    const r = root()
    await createRunRecord(r, { ...base, runId: "run-a" })
    expect((await updateRunRecord(r, "run-a", { status: "cancelled" })).status).toBe("cancelled")
  })

  it("lets a pending run fail, for a rejected attempt", async () => {
    const r = root()
    await createRunRecord(r, { ...base, runId: "run-a" })
    const rec = await updateRunRecord(r, "run-a", { status: "failed", error: { code: "invalid-input", message: "bad" } })
    expect(rec).toMatchObject({ status: "failed", error: { code: "invalid-input" } })
  })

  it("refuses illegal transitions", async () => {
    const r = root()
    await createRunRecord(r, { ...base, runId: "run-a" })
    expect(await code(updateRunRecord(r, "run-a", { status: "succeeded" }))).toBe("illegal-transition")
    await updateRunRecord(r, "run-a", { status: "running" })
    await updateRunRecord(r, "run-a", { status: "suspended" })
    expect(await code(updateRunRecord(r, "run-a", { status: "succeeded" }))).toBe("illegal-transition")
    expect((await readRunRecord(r, "run-a"))?.status).toBe("suspended")
  })

  it("keeps a terminal run immutable", async () => {
    const r = root()
    await createRunRecord(r, { ...base, runId: "run-a" })
    await updateRunRecord(r, "run-a", { status: "running" })
    await updateRunRecord(r, "run-a", { status: "failed", error: { code: "boom", message: "x" } })
    expect(await code(updateRunRecord(r, "run-a", { status: "running" }))).toBe("terminal-immutable")
    expect(await code(updateRunRecord(r, "run-a", { output: 1 }))).toBe("terminal-immutable")
    expect(await code(updateRunRecord(r, "nope", { status: "running" }))).toBe("not-found")
  })
})

describe("run nesting", () => {
  it("inherits rootRunId and lists direct children", async () => {
    const r = root()
    const t = (s: number) => () => new Date(Date.UTC(2026, 0, 1, 0, 0, s))
    await createRunRecord(r, { ...base, runId: "root" })
    const c1 = await createRunRecord(r, { ...base, kind: "workflow", runId: "c1", parentRunId: "root", now: t(1) })
    const c2 = await createRunRecord(r, { ...base, kind: "tool", runId: "c2", parentRunId: "root", now: t(2) })
    const g = await createRunRecord(r, { ...base, runId: "g1", parentRunId: "c1" })
    expect(c1.rootRunId).toBe("root")
    expect(g).toMatchObject({ parentRunId: "c1", rootRunId: "root" })
    expect((await listChildRunRecords(r, "root")).map((x) => x.runId)).toEqual([c1.runId, c2.runId])
    expect((await listChildRunRecords(r, "g1"))).toEqual([])
    expect(await code(createRunRecord(r, { ...base, parentRunId: "ghost" }))).toBe("parent-not-found")
  })
})

describe("run artifacts", () => {
  it("records the sha256 and size computed from the file", async () => {
    const r = root()
    await createRunRecord(r, { ...base, runId: "run-a" })
    const body = "hello artifact"
    writeFileSync(join(r, "run-a", "artifacts", "out.txt"), body)
    const entry = await addRunArtifact(r, "run-a", { key: "out", path: "artifacts/out.txt", stepId: "s1", contentType: "text/plain" })
    expect(entry).toEqual({
      key: "out",
      path: "artifacts/out.txt",
      sha256: createHash("sha256").update(body).digest("hex"),
      size: body.length,
      contentType: "text/plain",
      stepId: "s1",
    })
    expect((await readRunRecord(r, "run-a"))?.artifacts).toEqual([entry])
  })

  it("refuses a path outside the workspace and a missing file", async () => {
    const r = root()
    await createRunRecord(r, { ...base, runId: "run-a" })
    writeFileSync(join(r, "outside.txt"), "x")
    expect(await code(addRunArtifact(r, "run-a", { key: "k", path: "../outside.txt", stepId: "s" }))).toBe("invalid-artifact")
    expect(await code(addRunArtifact(r, "run-a", { key: "k", path: "artifacts/none.txt", stepId: "s" }))).toBe("invalid-artifact")
  })

  it("refuses a symlink that escapes the workspace", async () => {
    const r = root()
    await createRunRecord(r, { ...base, runId: "run-a" })
    const outside = join(root(), "secret.txt")
    writeFileSync(outside, "secret")
    symlinkSync(outside, join(r, "run-a", "artifacts", "link.txt"))
    expect(await code(addRunArtifact(r, "run-a", { key: "k", path: "artifacts/link.txt", stepId: "s" }))).toBe("invalid-artifact")
  })
})

describe("validateRunRecord", () => {
  it("rejects a root run whose rootRunId is not itself and unknown fields", async () => {
    const r = root()
    const rec = await createRunRecord(r, { ...base, runId: "run-a" })
    expect(() => validateRunRecord({ ...rec, rootRunId: "other" })).toThrow(/rootRunId/)
    for (const bad of ["2026", "Jan 1 2026", "2026-01-01", "2026-02-30T00:00:00Z"]) {
      expect(() => validateRunRecord({ ...rec, createdAt: bad })).toThrow(/createdAt/)
    }
    expect(() => validateRunRecord({ ...rec, createdAt: "2026-01-01T00:00:00.000Z" })).not.toThrow()
    expect(() => validateRunRecord({ ...rec, extra: 1 })).toThrow(/unknown field/)
    expect(() => validateRunRecord({ ...rec, artifacts: [{ key: "k", path: "p", sha256: "zz", size: 1, stepId: "s" }] })).toThrow(/sha256/)
  })
})
