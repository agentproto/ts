import type { IncomingMessage, ServerResponse } from "node:http"

import { sessionEventsPath } from "../transcripts/transcript-writer.js"
import { readTailRecords } from "../transcripts/tail-records.js"
import { sendJsonNegotiated } from "./http-session-streams.js"

const TAIL_MAX = 2000

/**
 * `GET /sessions/:id/events?tail=N`: the last N records of the session's
 * `events.jsonl` (oldest first, N clamped to 2000), read from the end of the
 * file. `hasMore` tells whether older records exist; `nextSeq` is the newest
 * seq, so a client can carry on with `?since=<nextSeq>` or the live stream.
 */
export async function sendEventsTail(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  tailRaw: string,
): Promise<void> {
  const fail = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  if (!/^\d+$/.test(tailRaw) || Number.parseInt(tailRaw, 10) < 1) {
    fail(400, { error: "invalid_tail", message: "tail must be a positive integer" })
    return
  }
  let tail: Awaited<ReturnType<typeof readTailRecords>>
  try {
    tail = await readTailRecords(sessionEventsPath(sessionId), Math.min(Number.parseInt(tailRaw, 10), TAIL_MAX))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
    fail(404, { error: "no_transcript" })
    return
  }
  const lastSeq = tail.records[tail.records.length - 1]?.seq
  await sendJsonNegotiated(req, res, 200, {
    sessionId,
    events: tail.records,
    nextSeq: typeof lastSeq === "number" ? lastSeq : 0,
    complete: true,
    hasMore: tail.hasMore,
  })
}
