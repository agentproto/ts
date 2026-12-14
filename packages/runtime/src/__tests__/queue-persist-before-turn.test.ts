/**
 * The dequeue must reach disk before the turn it belongs to starts.
 *
 * `dispatchQueuedPrompt` pops the head of `promptQueue` and then runs the turn.
 * If that pop only reached disk through the debounced persist, a hard kill in
 * between left the in-flight prompt looking like a prompt that never ran, and
 * a boot that drains the persisted queue would hand a possibly-executed turn to
 * the adapter a second time. This pins the ordering directly: from inside the
 * dispatched turn's `send()`, the persisted queue no longer carries it.
 */

import { describe, expect, it } from "vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionsRegistry, type AgentSessionLike, type SessionDescriptor } from "../sessions/sessions.js"

async function until(pred: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** The queue ids a row carries in the persisted snapshot, or undefined while
 *  the file or the row is not there yet. */
function persistedQueueIds(persistPath: string, id: string): string[] | undefined {
  try {
    const body = JSON.parse(readFileSync(persistPath, "utf8")) as {
      sessions?: Array<{ id?: string; promptQueue?: Array<{ id?: string }> }>
    }
    const row = body.sessions?.find(s => s.id === id)
    return row?.promptQueue?.map(p => String(p.id))
  } catch {
    return undefined
  }
}

describe("a dispatched prompt is off the persisted queue before its turn starts", () => {
  it("flushes the dequeue before send(), so a hard kill cannot re-run it", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "queue-persist-"))
    const persistPath = join(tmp, "sessions.json")
    let release: () => void = () => {}
    const firstTurnGate = new Promise<void>(resolve => {
      release = resolve
    })
    let turn = 0
    let seenByDispatchedTurn: string[] | undefined
    let id = ""
    const agent: AgentSessionLike = {
      sessionId: "acp-queue-persist",
      async *send() {
        turn += 1
        if (turn === 1) {
          await firstTurnGate
        } else if (seenByDispatchedTurn === undefined) {
          seenByDispatchedTurn = persistedQueueIds(persistPath, id)
        }
        yield { kind: "turn-end", reason: "completed" }
      },
      async cancel() {},
      async close() {},
    }
    const registry = createSessionsRegistry({ persistPath, transcriptDir: join(tmp, "transcripts") })
    try {
      const desc: SessionDescriptor = registry.spawnAgent({ workspaceSlug: "w", cwd: "/tmp", agentSession: agent, adapterSlug: "mock" })
      id = desc.id
      await registry.enqueuePrompt(id, "work", { queue: true })
      await until(() => turn === 1 && registry.get(id)?.busy === true, "the first turn to start")
      const queued = await registry.enqueuePrompt(id, "follow-up", { queue: true })
      expect(queued.pending).toBe(true)
      const queueId = registry.get(id)?.promptQueue?.[0]?.id
      expect(queueId).toBeTruthy()
      // The parked prompt reaches disk on the ordinary debounced write.
      await until(
        () => persistedQueueIds(persistPath, id)?.includes(String(queueId)) === true,
        "the parked prompt to be persisted"
      )

      release()
      await until(() => seenByDispatchedTurn !== undefined, "the queued turn to start")

      expect(seenByDispatchedTurn).not.toContain(String(queueId))
      expect(seenByDispatchedTurn).toEqual([])
    } finally {
      registry.shutdown()
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10 })
    }
  })
})
