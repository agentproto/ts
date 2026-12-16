import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { watchAdmissionStatus } from "../admission-wait.js"

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

const gateExists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  )

const appendLine = (path: string, line: unknown): Promise<void> =>
  writeFile(path, `${JSON.stringify(line)}\n`, { flag: "a" })

describe("watchAdmissionStatus", () => {
  it("releases the slot again and keeps pending gates closed when a second guard waits during re-acquire", async () => {
    const dir = await mkdtemp(join(tmpdir(), "admission-wait-"))
    try {
      const statusPath = join(dir, "status.jsonl")
      const gatePath = join(dir, "gate")
      await writeFile(statusPath, "")
      const events: string[] = []
      const admissions = [deferred(), deferred()]
      let admitCalls = 0
      const watcher = watchAdmissionStatus({
        statusPath,
        gatePath,
        pollMs: 5,
        hooks: {
          onAdmissionWait: () => { events.push("wait") },
          onAdmissionAdmitted: () => {
            const index = admitCalls++
            events.push(`admitted:${index}`)
            return admissions[index]!.promise
          },
        },
      })
      try {
        await appendLine(statusPath, { state: "waiting", token: "a" })
        await vi.waitFor(() => expect(events).toEqual(["wait"]), { timeout: 2_000 })
        await appendLine(statusPath, { state: "admitted", token: "a" })
        await vi.waitFor(() => expect(events).toEqual(["wait", "admitted:0"]), { timeout: 2_000 })

        // A second guard starts waiting while the first re-acquire is queued.
        await appendLine(statusPath, { state: "waiting", token: "b" })
        await new Promise(resolve => setTimeout(resolve, 100))

        // The first acquire resolves: no gate may open, and waiting for "b"
        // drops the just-acquired slot again.
        admissions[0]!.resolve()
        await vi.waitFor(() => expect(events).toEqual(["wait", "admitted:0", "wait"]), { timeout: 2_000 })
        await expect(gateExists(`${gatePath}.a`)).resolves.toBe(false)
        await expect(gateExists(`${gatePath}.b`)).resolves.toBe(false)

        await appendLine(statusPath, { state: "admitted", token: "b" })
        await vi.waitFor(
          () => expect(events).toEqual(["wait", "admitted:0", "wait", "admitted:1"]),
          { timeout: 2_000 },
        )
        admissions[1]!.resolve()
        await vi.waitFor(async () => {
          await expect(readFile(`${gatePath}.a`, "utf8")).resolves.toBe("go")
          await expect(readFile(`${gatePath}.b`, "utf8")).resolves.toBe("go")
        }, { timeout: 2_000 })
        // The slot stays held once the gates open: no release after "go".
        expect(events).toEqual(["wait", "admitted:0", "wait", "admitted:1"])
      } finally {
        watcher.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each([
    ["admitted", [{ state: "admitted", token: "b" }]],
    ["admitted then done", [{ state: "admitted", token: "b" }, { state: "done", token: "b" }]],
  ])("does not open gates when a second guard waits and is %s during re-acquire", async (_label, lines) => {
    const dir = await mkdtemp(join(tmpdir(), "admission-wait-overlap-"))
    try {
      const statusPath = join(dir, "status.jsonl")
      const gatePath = join(dir, "gate")
      await writeFile(statusPath, "")
      const events: string[] = []
      const admissions = [deferred(), deferred()]
      let admitCalls = 0
      const watcher = watchAdmissionStatus({
        statusPath,
        gatePath,
        pollMs: 5,
        hooks: {
          onAdmissionWait: () => { events.push("wait") },
          onAdmissionAdmitted: () => {
            const index = admitCalls++
            events.push(`admitted:${index}`)
            return admissions[index]!.promise
          },
        },
      })
      try {
        await appendLine(statusPath, { state: "waiting", token: "a" })
        await vi.waitFor(() => expect(events).toEqual(["wait"]), { timeout: 2_000 })
        await appendLine(statusPath, { state: "admitted", token: "a" })
        await vi.waitFor(() => expect(events).toEqual(["wait", "admitted:0"]), { timeout: 2_000 })

        // b both waits and finishes its admission cycle while a's re-acquire
        // is still in flight: the queued release must still run before gates
        // open, and a fresh acquire must complete first.
        await appendLine(statusPath, { state: "waiting", token: "b" })
        for (const line of lines) await appendLine(statusPath, line)
        await new Promise(resolve => setTimeout(resolve, 100))

        admissions[0]!.resolve()
        await vi.waitFor(
          () => expect(events).toEqual(["wait", "admitted:0", "wait", "admitted:1"]),
          { timeout: 2_000 },
        )
        await expect(gateExists(`${gatePath}.a`)).resolves.toBe(false)
        await expect(gateExists(`${gatePath}.b`)).resolves.toBe(false)

        admissions[1]!.resolve()
        await vi.waitFor(async () => {
          await expect(readFile(`${gatePath}.a`, "utf8")).resolves.toBe("go")
          await expect(readFile(`${gatePath}.b`, "utf8")).resolves.toBe("go")
        }, { timeout: 2_000 })
        expect(events).toEqual(["wait", "admitted:0", "wait", "admitted:1"])
      } finally {
        watcher.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("writes the gate with deny when the re-acquire hook fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "admission-wait-deny-"))
    try {
      const statusPath = join(dir, "status.jsonl")
      const gatePath = join(dir, "gate")
      await writeFile(statusPath, "")
      const watcher = watchAdmissionStatus({
        statusPath,
        gatePath,
        pollMs: 5,
        hooks: {
          onAdmissionAdmitted: () => { throw new Error("cancelled") },
        },
      })
      try {
        await appendLine(statusPath, { state: "waiting", token: "a" })
        await appendLine(statusPath, { state: "admitted", token: "a" })
        await vi.waitFor(async () => {
          await expect(readFile(`${gatePath}.a`, "utf8")).resolves.toBe("deny")
        }, { timeout: 2_000 })
      } finally {
        watcher.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
