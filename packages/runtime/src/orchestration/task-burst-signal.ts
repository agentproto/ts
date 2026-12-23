import type { SessionEvent } from "../sessions/event-bus.js"
import type { Signal } from "./session-follow.js"

/** `task:burst` → a `task-burst` follow signal. It names no session and no
 *  `boardId` (that field routes board follows); the board, when there is one,
 *  is in `detail`. */
export function burstSignalOf(ev: Extract<SessionEvent, { type: "task:burst" }>): Omit<Signal, "envelope"> {
  const where = ev.boardId ? ` on ${ev.boardId}` : ""
  const rate = ev.reason === "new-board" ? "first task" : `${ev.count} tasks in ${Math.max(1, Math.round(ev.windowMs / 60_000))} min`
  const who = ev.creators.length > 0 ? ` by ${ev.creators.join(", ")}` : ""
  return {
    sessionId: "",
    event: "task-burst",
    awaitingInput: false,
    empty: false,
    ts: ev.ts,
    detail: `${ev.reason}${where}: ${rate}${who}; e.g. ${ev.sampleTitles.join(" | ")}`,
    key: `burst:${ev.reason}:${ev.boardId ?? ""}:${ev.ts}`,
  }
}
