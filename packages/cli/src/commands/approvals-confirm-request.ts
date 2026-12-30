/**
 * The other half of `agentproto approvals confirm <id>`: an ordinary approval request, answered at the terminal. Its gates (a real terminal, not inside an agent
 * session, the daemon on this machine) are the command's own, checked before this runs. The answer goes through the daemon's approval cards surface, signed with
 * the operator credential, so the daemon records it as a card decision (`ui_card`).
 */

import { plain } from "../util/plain-text.js"
import { describeDaemonError, formatHttpError } from "./_daemon-helpers.js"
import type { ConfirmDeps } from "./approvals-confirm.js"

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const oneLine = (v: unknown): string => plain(typeof v === "string" ? v : (JSON.stringify(v) ?? "")).replace(/\n/g, "\\n")

/** Every value of the record, one per line; a text of several lines keeps them, each behind a bar, so none can pass for another field. */
function show(value: unknown, name: string, indent: string): string[] {
  if (typeof value === "string" && value.includes("\n")) return [`${indent}${name}:`, ...plain(value).split("\n").map(l => `${indent}  | ${l}`)]
  if (Array.isArray(value)) return [`${indent}${name}:`, ...value.flatMap((v, i) => show(v, String(i + 1), `${indent}  `))]
  if (isRecord(value)) return [`${indent}${name}:`, ...Object.entries(value).flatMap(([k, v]) => show(v, oneLine(k), `${indent}  `))]
  return [`${indent}${name}: ${oneLine(value)}`]
}

export async function confirmRequest(id: string, base: string, token: string | undefined, deps: ConfirmDeps): Promise<number> {
  const fail = (msg: string): number => {
    deps.err(`agentproto approvals confirm: ${plain(msg)}\n`)
    return 2
  }
  const path = `/approvals/${encodeURIComponent(id)}`
  const read = async (): Promise<Record<string, unknown> | number> => {
    let res: { status: number; body: string }
    try { res = await deps.call(base, token, "GET", path) } catch (err) { return fail(describeDaemonError(err instanceof Error ? err.message : String(err))) }
    if (res.status === 404) return fail("no such request on this daemon.")
    if (res.status < 200 || res.status >= 300) return fail(describeDaemonError(formatHttpError(res.status, res.body).message))
    try {
      const parsed: unknown = JSON.parse(res.body)
      if (isRecord(parsed) && parsed.id === id && typeof parsed.status === "string" && typeof parsed.payloadHash === "string") return parsed
    } catch { /* said below */ }
    return fail("the daemon's answer is not an approval request.")
  }
  const record = await read()
  if (typeof record === "number") return record
  const { title, ...rest } = record
  deps.out(`${[oneLine(title), "", ...Object.entries(rest).flatMap(([k, v]) => show(v, oneLine(k), ""))].join("\n")}\n`)
  if (record.status !== "pending") {
    deps.out(`\nThis request is not waiting any more (${oneLine(record.status)}).\n`)
    return 0
  }
  if (record.personal === true) return fail("this request is for the owner in person: answer it from its Telegram card.")
  if (Array.isArray(record.channels) && !record.channels.includes("ui_card")) return fail(`this request is not answered from a terminal: answer it on its channel (${record.channels.map(oneLine).join(", ")}).`)
  const files = isRecord(record.preview) && Array.isArray(record.preview.attachments) && record.preview.attachments.length > 0
  if (files) deps.out("\nThis command cannot show the files of this request, so it will not approve it.\n")
  const typed = (await deps.ask(files ? '\nType "no" to refuse; anything else leaves it waiting: ' : '\nType "yes" to approve, "no" to refuse; anything else leaves it waiting: ')).trim()
  if (typed !== "no" && (typed !== "yes" || files)) {
    deps.out("Left waiting: nothing was answered.\n")
    return 0
  }
  const now = await read()
  if (typeof now === "number") return now
  if (now.status !== "pending" || now.payloadHash !== record.payloadHash || JSON.stringify(now.preview) !== JSON.stringify(record.preview)) {
    return fail("the request is not the one that was displayed any more: run the command again.")
  }
  let answer: { ok: boolean; message?: string }
  try { answer = await deps.card(base, token, id, typed === "yes" ? "approve" : "deny") } catch (err) { return fail(describeDaemonError(err instanceof Error ? err.message : String(err))) }
  if (!answer.ok) return fail(`the daemon did not take the answer: ${answer.message ?? "no reason given"}`)
  deps.out(typed === "yes" ? "Approved.\n" : "Refused.\n")
  return 0
}
