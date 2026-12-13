/**
 * `POST /host/processes/:pid/stop` — the request handler, split out of
 * `http-server.ts` (whose size is capped by the runtime freeze). `http-server`
 * does the auth gate and body read, then calls this with the parsed body; the
 * decision itself is `stop-process.ts`'s `stopSessionProcess`.
 */

import { execFile } from "node:child_process"
import { createProcessTableSource } from "./process-stats.js"
import { createSessionMessage, type SessionMessage } from "../messaging/session-message.js"
import {
  defaultStopProcessLogPath,
  jsonlLogger,
  MAX_STOP_GRACE_MS,
  stopSessionProcess,
  type StopProcessSession,
} from "../host/stop-process.js"

/** The slice of a session row the stop decision reads. */
export interface StopSessionRow {
  id: string
  pid?: number | null
  status: string
  label?: string | null
  slug?: string | null
}

export interface StopProcessHttpInput {
  pid: number
  body: Record<string, unknown>
  /** The attested caller session id, else undefined (= operator). */
  callerSessionId?: string
  listSessions: () => readonly StopSessionRow[]
  sendMessage: (message: SessionMessage, opts: { source: string }) => Promise<unknown>
  logPath?: string
}

export interface StopProcessHttpOutcome {
  status: number
  body: unknown
}

export async function handleStopProcessRequest(
  input: StopProcessHttpInput,
): Promise<StopProcessHttpOutcome> {
  const { body } = input
  const reason = typeof body.reason === "string" ? body.reason : ""
  const graceRaw = body.graceMs
  if (
    graceRaw !== undefined &&
    (typeof graceRaw !== "number" || !Number.isInteger(graceRaw) || graceRaw < 0 || graceRaw > MAX_STOP_GRACE_MS)
  ) {
    return {
      status: 400,
      body: { error: "invalid_grace", message: `graceMs must be an integer between 0 and ${MAX_STOP_GRACE_MS}` },
    }
  }
  const result = await stopSessionProcess(
    {
      pid: input.pid,
      reason,
      by: input.callerSessionId ?? "operator",
      ...(typeof graceRaw === "number" ? { graceMs: graceRaw } : {}),
    },
    {
      table: createProcessTableSource(10_000),
      sessions: () =>
        input.listSessions().map(
          (d): StopProcessSession => ({
            id: d.id,
            pid: d.pid ?? null,
            live: d.status === "running" || d.status === "starting",
            ...((d.label ?? d.slug) ? { label: (d.label ?? d.slug)! } : {}),
          }),
        ),
      daemonPid: process.pid,
      ...(typeof process.getuid === "function" ? { uid: process.getuid() } : {}),
      kill: (pid, signal) => {
        process.kill(pid, signal)
      },
      alive: pid => {
        try {
          process.kill(pid, 0)
          return true
        } catch (err) {
          return (err as NodeJS.ErrnoException).code === "EPERM"
        }
      },
      sleep: ms => new Promise(r => setTimeout(r, ms)),
      isZombie: pid =>
        new Promise(resolve => {
          execFile("ps", ["-o", "stat=", "-p", String(pid)], { timeout: 2000 }, (err, stdout) => {
            resolve(!err && stdout.trim().startsWith("Z"))
          })
        }),
      log: jsonlLogger(input.logPath ?? defaultStopProcessLogPath()),
      notify: async (owner, text, data) => {
        await input.sendMessage(
          createSessionMessage({
            to: owner.sessionId,
            from: { relation: "system" },
            kind: "notice",
            urgency: "next-turn",
            correlationId: `host-stop-process:${String(data.pid)}`,
            text,
            data,
          }),
          { source: "host-stop-process" },
        )
        return true
      },
    },
  )
  const status = result.ok ? 200 : result.code === "invalid-reason" || result.code === "invalid-pid" ? 400 : 403
  return { status, body: result }
}
