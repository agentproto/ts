/**
 * Direct tests for session-prompt-queue.ts (helpers moved verbatim out of
 * sessions.ts), plus a check that sessions.ts still re-exports them.
 */
import { describe, it, expect } from "vitest"

import * as sessions from "../sessions/sessions.js"
import type { SessionDescriptor } from "../sessions/sessions.js"
import {
  INBOX_CAP,
  INBOX_HARD_CAP,
  LEGACY_CHILD_NOTICE_SOURCE,
  PROMPT_DEDUPE_MAX,
  PROMPT_DEDUPE_TTL_MS,
  DEFAULT_PENDING_PROMPT_STALE_MS,
  findPromptDedupe,
  isChildPromptSource,
  isRuntimeAutoCompactSource,
  migratePendingChildNotices,
  pendingPromptViews,
  previewPrompt,
  promptOriginLabel,
  recordPromptDedupe,
  textOfContentBlock,
  type QueuedPrompt,
} from "../sessions/prompt-queue.js"

describe("sessions.ts re-exports", () => {
  it("re-exports the moved public names unchanged", () => {
    expect(sessions.previewPrompt).toBe(previewPrompt)
    expect(sessions.promptOriginLabel).toBe(promptOriginLabel)
    expect(sessions.pendingPromptViews).toBe(pendingPromptViews)
    expect(sessions.migratePendingChildNotices).toBe(migratePendingChildNotices)
    expect(sessions.INBOX_CAP).toBe(INBOX_CAP)
    expect(sessions.INBOX_HARD_CAP).toBe(INBOX_HARD_CAP)
  })
})

describe("constants", () => {
  it("keeps the literal values", () => {
    expect(INBOX_CAP).toBe(200)
    expect(INBOX_HARD_CAP).toBe(400)
    expect(PROMPT_DEDUPE_MAX).toBe(128)
    expect(PROMPT_DEDUPE_TTL_MS).toBe(86_400_000)
    expect(DEFAULT_PENDING_PROMPT_STALE_MS).toBe(300_000)
    expect(LEGACY_CHILD_NOTICE_SOURCE).toBe("child:legacy")
  })
})

describe("textOfContentBlock", () => {
  it("returns the text of a text-bearing block, else empty", () => {
    expect(textOfContentBlock({ type: "text", text: "hi" })).toBe("hi")
    expect(textOfContentBlock({ text: "loose" })).toBe("loose")
    expect(textOfContentBlock({ type: "image" })).toBe("")
    expect(textOfContentBlock(null)).toBe("")
    expect(textOfContentBlock("str")).toBe("")
  })
})

describe("source predicates", () => {
  it("isChildPromptSource", () => {
    expect(isChildPromptSource("child:sess_1")).toBe(true)
    expect(isChildPromptSource("agent:sess_1")).toBe(false)
    expect(isChildPromptSource(undefined)).toBe(false)
  })
  it("isRuntimeAutoCompactSource", () => {
    expect(isRuntimeAutoCompactSource("runtime:auto-compact")).toBe(true)
    expect(isRuntimeAutoCompactSource("runtime:auto-compact-resume")).toBe(true)
    expect(isRuntimeAutoCompactSource("runtime:other")).toBe(false)
    expect(isRuntimeAutoCompactSource(undefined)).toBe(false)
  })
})

describe("prompt dedupe", () => {
  const now = Date.parse("2026-01-02T00:00:00.000Z")

  it("finds a key accepted inside the TTL window only", () => {
    const fresh = { key: "k", at: new Date(now - 1000).toISOString() }
    const stale = { key: "k", at: new Date(now - PROMPT_DEDUPE_TTL_MS - 1).toISOString() }
    expect(findPromptDedupe([fresh], "k", now)).toBe(true)
    expect(findPromptDedupe([stale], "k", now)).toBe(false)
    expect(findPromptDedupe([fresh], "other", now)).toBe(false)
    expect(findPromptDedupe(undefined, "k", now)).toBe(false)
  })

  it("records a key, drops expired entries and bounds the list", () => {
    const desc = {
      promptDedupe: [{ key: "old", at: new Date(now - PROMPT_DEDUPE_TTL_MS - 1).toISOString() }],
    } as unknown as SessionDescriptor
    recordPromptDedupe(desc, "new", now)
    expect(desc.promptDedupe).toEqual([{ key: "new", at: new Date(now).toISOString() }])

    const full = { promptDedupe: [] } as unknown as SessionDescriptor
    for (let i = 0; i < PROMPT_DEDUPE_MAX + 5; i++) recordPromptDedupe(full, `k${i}`, now)
    expect(full.promptDedupe).toHaveLength(PROMPT_DEDUPE_MAX)
    expect(full.promptDedupe?.[0]?.key).toBe("k5")
  })
})

describe("migratePendingChildNotices", () => {
  it("is a no-op without the legacy field", () => {
    const desc = { promptQueue: [] } as unknown as SessionDescriptor
    migratePendingChildNotices(desc)
    expect(desc.promptQueue).toEqual([])
  })

  it("moves non-empty string notices to the end of the queue and drops the field", () => {
    const existing: QueuedPrompt = { id: "q_a", message: "first", queuedAt: "2026-01-01T00:00:00.000Z" }
    const desc = {
      promptQueue: [existing],
      pendingChildCrashNotices: ["crashed", ""],
    } as unknown as SessionDescriptor
    migratePendingChildNotices(desc)
    expect("pendingChildCrashNotices" in desc).toBe(false)
    expect(desc.promptQueue).toHaveLength(2)
    const migrated = desc.promptQueue?.[1]
    expect(migrated?.message).toBe("crashed")
    expect(migrated?.source).toBe(LEGACY_CHILD_NOTICE_SOURCE)
    expect(migrated?.origin).toBe(LEGACY_CHILD_NOTICE_SOURCE)
    expect(migrated?.id).toMatch(/^q_[0-9a-f-]{8}$/)
  })
})

describe("pendingPromptViews", () => {
  it("projects age, stale flag and deadline", () => {
    const now = Date.parse("2026-01-01T00:10:00.000Z")
    const queue: QueuedPrompt[] = [
      { id: "q1", message: "old one", queuedAt: "2026-01-01T00:00:00.000Z", origin: "agent:sess_x", deliverBy: "2026-01-01T01:00:00.000Z" },
      { id: "q2", message: "new one", queuedAt: "2026-01-01T00:09:00.000Z" },
    ]
    expect(pendingPromptViews(queue, now)).toEqual([
      {
        id: "q1",
        origin: "agent sess_x",
        preview: "old one",
        queuedAt: "2026-01-01T00:00:00.000Z",
        ageMs: 600_000,
        stale: true,
        deliverBy: "2026-01-01T01:00:00.000Z",
      },
      { id: "q2", origin: "user", preview: "new one", queuedAt: "2026-01-01T00:09:00.000Z", ageMs: 60_000 },
    ])
    expect(pendingPromptViews(undefined, now)).toEqual([])
  })
})
