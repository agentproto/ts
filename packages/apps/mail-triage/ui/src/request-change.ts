/**
 * "Request a change": a person says what is wrong with how one mail was
 * filed, and the request goes to the app's main agent. The recipient is the
 * manifest's `main` agent, never a choice on screen. Its session opens with a
 * first message that carries the request, the mail and the rule.
 */
import { APP_ID, callApp } from "./bridge.js"
import { MANIFEST } from "./manifest.gen.js"

export interface ChangeRequest {
  /** What the person wants changed, in their words. */
  request: string
  mail: { id: string; from: string; subject: string }
  /** The rule (family) that filed the mail, as the pass recorded it. */
  rule: { id: string; action: string; label: string | null }
  /** The pass that filed it. */
  pass: { id: string; startedAt: string }
}

/** The first message of the main agent's session. Plain text, every field on its own line. */
export function changeRequestPrompt(req: ChangeRequest): string {
  const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()
  return [
    "A change is requested on how Mail Triage filed a mail.",
    "",
    "Request:",
    req.request.trim(),
    "",
    "Mail:",
    `- id: ${oneLine(req.mail.id)}`,
    `- from: ${oneLine(req.mail.from)}`,
    `- subject: ${oneLine(req.mail.subject)}`,
    "",
    "Rule that filed it:",
    `- family: ${oneLine(req.rule.id)}`,
    `- action: ${oneLine(req.rule.action)}`,
    ...(req.rule.label ? [`- label: ${oneLine(req.rule.label)}`] : []),
    `- pass: ${oneLine(req.pass.id)} (started ${oneLine(req.pass.startedAt)})`,
  ].join("\n")
}

export interface ChangeRequestSent {
  /** The main agent's session, as the host started it; undefined when the host gave no id. */
  session?: string
}

/** Starts the main agent's session with the request. Throws when the host starts none. */
export async function sendChangeRequest(req: ChangeRequest): Promise<ChangeRequestSent> {
  const res = (await callApp("app_run", { appId: APP_ID, agents: [MANIFEST.main], prompt: changeRequestPrompt(req) })) as {
    sessions?: Array<{ agentId?: unknown; sessionId?: unknown }>
    errors?: Array<{ error?: unknown }>
  }
  const sessions = Array.isArray(res?.sessions) ? res.sessions : []
  const mine = sessions.find(s => s.agentId === MANIFEST.main) ?? sessions[0]
  if (!mine) {
    const first = Array.isArray(res?.errors) ? res.errors[0]?.error : undefined
    throw new Error(typeof first === "string" ? first : "the main agent did not start")
  }
  return typeof mine?.sessionId === "string" && mine.sessionId !== "" ? { session: mine.sessionId } : {}
}
