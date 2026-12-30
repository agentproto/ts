/**
 * `agentproto approvals confirm <id>`
 *
 * Also answers an ordinary approval request (`approvals-confirm-request.ts`) when the id is not a rules change.
 *
 * Reads a request to change the approval rules, shows ALL of it, and asks for the answer at the keyboard. It is the operator's way to answer without the phone:
 * the proof is this machine's operator credential, signed for the request, and the answer carries the hash of the request it displayed, so a request that is not
 * the one on screen is refused. There is no option that answers for you (no `--yes`), and nothing is read from a pipe: it needs a real terminal and is refused
 * inside an agent session. Everything it prints that another party wrote is escaped: a rule name cannot hide a line or move the cursor.
 */

import { createInterface } from "node:readline/promises"

import { plain } from "../util/plain-text.js"
import { decideByCard } from "./approvals-card-call.js"
import { confirmRequest } from "./approvals-confirm-request.js"
import { daemonFetch, discoverDaemon, describeDaemonError, printNoDaemonError, formatHttpError, type DaemonDiscoveryReport } from "./_daemon-helpers.js"

export { plain }

const USAGE = `agentproto approvals confirm — answer an approval request, or a request to change the approval rules, at the terminal

Usage:
  agentproto approvals confirm <id>

Shows the whole change (what it loosens and tightens, what the rules do before
and after, the block) and the hash of the request, then asks. Type "yes" to
approve, "no" to refuse; anything else leaves the request waiting. The first
answer wins: the phone card and this command answer the same request.

An ordinary request is shown with all the daemon says about it, then answered
the same way. A request for the owner in person is answered in Telegram.

There is no option to answer for you, and it needs a real terminal (nothing is
read from a pipe). It is refused inside an agent session.
`

export interface ConfirmDeps {
  env: NodeJS.ProcessEnv
  out(text: string): void
  err(text: string): void
  /** Whether both input and output are a terminal. */
  interactive(): boolean
  discover(): Promise<DaemonDiscoveryReport>
  /** GET or POST on the daemon, with the operator credential. Resolves to the status and body text. */
  call(base: string, token: string | undefined, method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; body: string }>
  /** Answers an ordinary request through the approval cards surface. */
  card(base: string, token: string | undefined, id: string, decision: "approve" | "deny"): Promise<{ ok: boolean; message?: string }>
  /** Reads one line the person types. */
  ask(question: string): Promise<string>
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"])

const realDeps = (): ConfirmDeps => ({
  env: process.env,
  out: t => void process.stdout.write(t),
  err: t => void process.stderr.write(t),
  interactive: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
  discover: () => discoverDaemon(),
  call: async (base, token, method, path, body) => {
    const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {}
    const init: { method: string; headers: Record<string, string>; body?: string } = { method, headers }
    if (body !== undefined) { init.body = JSON.stringify(body); headers["content-type"] = "application/json" }
    const res = await daemonFetch(`${base}${path}`, init)
    return { status: res.status, body: await res.text() }
  },
  card: decideByCard,
  ask: async question => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try { return await rl.question(question) } finally { rl.close() }
  },
})

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === "string")

/** One line, whatever it holds: the escaped text with its line breaks written out. */
const oneLine = (text: string): string => plain(text).replace(/\n/g, "\\n")
/** Each line of `text` on a line of its own behind `prefix`, empty lines included: nothing in it can start a section of this screen. */
const prefixed = (prefix: string, text: string): string[] => plain(text).split("\n").map(line => `${prefix}${line}`)

const fail = (deps: ConfirmDeps, msg: string): number => {
  deps.err(`agentproto approvals confirm: ${plain(msg)}\n`)
  return 2
}

interface Outcome { applied?: unknown; reason?: unknown; message?: unknown }
interface Shown {
  status: string
  hash: string
  lines: string[]
  /** What this command cannot show as the page would: while there is any, only a refusal is taken. */
  problems: string[]
  outcome?: Outcome
}

const PREVIEW_KEYS = ["full", "summary", "changes", "text", "block", "replaces", "agentText", "notes"]
const CHANGE_KEYS = ["loosens", "tightens", "other", "wide", "lostFromUnsealedCopy"]

/**
 * What the request says, read as strictly as the approval page reads it: the keys it knows, of the types it knows, and nothing else. Whatever does not fit is a problem, said on
 * the screen, and then only a refusal is accepted. Shown in this order: the notes, the difference, whom it replaces, the whole block, and last the words an agent wrote, each of
 * its lines behind a mark of its own (an agent's text can never pass for a part of this screen).
 */
function lookOf(body: string): Shown | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(body) } catch { return undefined }
  if (!isRecord(parsed) || typeof parsed.payloadHash !== "string" || typeof parsed.status !== "string") return undefined
  const problems: string[] = []
  const preview = isRecord(parsed.preview) ? parsed.preview : undefined
  if (preview === undefined) problems.push("the request has no preview")
  const p = preview ?? {}
  for (const key of Object.keys(p)) if (!PREVIEW_KEYS.includes(key)) problems.push(`the preview has a key this command does not know ("${oneLine(key)}")`)
  if (p.full !== true) problems.push("the preview does not say it shows the whole change")
  if (typeof p.text !== "string") problems.push("the preview has no text")
  if (!("block" in p)) problems.push("the preview has no block")
  if (typeof p.summary !== "string") problems.push("the preview has no summary")
  if (typeof p.replaces !== "string") problems.push("the preview does not say what it replaces")
  if (p.notes !== undefined && !isTexts(p.notes)) problems.push("the notes are not a list of texts")
  const changes = isRecord(p.changes) ? p.changes : undefined
  if (changes === undefined) problems.push("the preview has no list of changes")
  for (const key of Object.keys(changes ?? {})) {
    if (!CHANGE_KEYS.includes(key)) problems.push(`the changes have a key this command does not know ("${oneLine(key)}")`)
    else if (!isTexts(changes?.[key])) problems.push(`the changes under "${key}" are not a list of texts`)
  }
  const agent = p.agentText
  if (agent !== undefined) {
    if (!isRecord(agent) || typeof agent.text !== "string" || typeof agent.writtenBy !== "string" || Object.keys(agent).some(k => k !== "text" && k !== "writtenBy")) problems.push("the words of the agent are not a text and who wrote it")
  }
  if (typeof parsed.title !== "string") problems.push("the request has no title")

  const lines: string[] = [oneLine(typeof parsed.title === "string" ? parsed.title : "(no title)"), ""]
  const notes = isTexts(p.notes) ? p.notes : []
  if (notes.length > 0) lines.push("Read first:", ...notes.flatMap(n => prefixed("  ", n)), "")
  const text = typeof p.text === "string" ? p.text : ""
  if (text !== "") lines.push(plain(text), "")
  // The page shows every entry of the changes; one that the text does not hold is shown here too.
  // By whole lines, indent removed, as the page compares: a short entry that sits inside another line is not shown by it.
  const shownLines = new Set(text.split("\n").map(l => l.trim()))
  const missing = CHANGE_KEYS.flatMap(k => (isTexts(changes?.[k]) ? (changes![k] as string[]).filter(entry => !shownLines.has(entry.trim())).map(entry => `${k}: ${entry}`) : []))
  if (missing.length > 0) lines.push("Also in the changes, and not in the text above:", ...missing.flatMap(m => prefixed("  ", m)), "")
  if (typeof p.replaces === "string") lines.push(`Replaces: ${oneLine(p.replaces)}`, "")
  lines.push("The whole block:", plain(JSON.stringify(p.block ?? null, null, 2) ?? "null"), "")
  if (isRecord(agent) && typeof agent.text === "string" && typeof agent.writtenBy === "string") {
    lines.push(`Words of the proposing agent (${oneLine(agent.writtenBy)}); every line is behind a bar, and none of it is checked:`, ...prefixed("  | ", agent.text), "")
  }
  return { status: parsed.status, hash: parsed.payloadHash, lines, problems, ...(isRecord(parsed.outcome) ? { outcome: parsed.outcome } : {}) }
}

/** What came of an answer, in words: never "nothing was written" when the daemon did not say so. */
function outcomeWords(status: string, outcome: Outcome | undefined): string {
  if (status === "approved") {
    if (outcome === undefined || typeof outcome.applied !== "boolean") return "The daemon did not say whether the rules were written: look at them (the Rules tab of the panel) before relying on either."
    const why = [outcome.reason, outcome.message].filter((x): x is string => typeof x === "string" && x !== "").map(plain).join(": ")
    if (outcome.applied) return `Approved and written: the sealed rules are the new ones.${why !== "" ? ` Warning, ${why}.` : ""}`
    return `Approved, but nothing was written${why !== "" ? `: ${why}` : ""}.`
  }
  return status === "denied" ? "Refused: nothing was written." : `The request ended as ${plain(status)}: nothing was written by this answer.`
}

export async function runApprovalsConfirm(args: readonly string[], over: Partial<ConfirmDeps> = {}): Promise<number> {
  const deps = { ...realDeps(), ...over }
  if (args.includes("--help") || args.includes("-h")) {
    deps.out(USAGE)
    return 0
  }
  if (args.some(a => a === "--yes" || a === "-y")) return fail(deps, "this command has no option that answers for you: read the change and type your answer.")
  const flags = args.filter(a => a.startsWith("-"))
  if (flags.length > 0) return fail(deps, `unknown option "${flags[0]}".\n\n${USAGE}`)
  const [id, ...more] = args
  if (id === undefined || more.length > 0 || !/^apr_[A-Za-z0-9]{1,64}$/.test(id)) return fail(deps, `give the id of one request (apr_...).\n\n${USAGE}`)
  // Before any call: the rules are answered by the operator, not by a session.
  if ((deps.env.AGENTPROTO_SESSION_ID ?? "") !== "") return fail(deps, "this command is for the operator and is refused inside an agent session. Run it from your own terminal.")
  if (!deps.interactive()) return fail(deps, "this command needs a real terminal: it asks you at the keyboard, and reads nothing from a pipe or a file.")
  const report = await deps.discover()
  const endpoint = report.found
  if (!endpoint) {
    printNoDaemonError(report, "agentproto approvals confirm", deps.err)
    return 2
  }
  let base: URL
  try { base = new URL(endpoint.url) } catch { return fail(deps, "the daemon's address is not a valid URL.") }
  if (!LOOPBACK.has(base.hostname)) return fail(deps, "a request is answered from the machine the daemon runs on, at its local address.")
  const path = `/approvals/rules/request/${encodeURIComponent(id)}`
  const refused = (status: number, body: string): number => {
    if (status === 403) return fail(deps, "the daemon did not accept this machine's operator credential for this request. Run the command from your own terminal, as the user the daemon runs as.")
    if (status === 404) return fail(deps, "no such rules change on this daemon.")
    return fail(deps, describeDaemonError(formatHttpError(status, body).message))
  }
  let read: { status: number; body: string }
  try { read = await deps.call(base.origin, endpoint.token, "GET", path) } catch (err) { return fail(deps, describeDaemonError(err instanceof Error ? err.message : String(err))) }
  if (read.status === 404) return confirmRequest(id, base.origin, endpoint.token, deps)
  if (read.status < 200 || read.status >= 300) return refused(read.status, read.body)
  const look = lookOf(read.body)
  if (look === undefined) return fail(deps, "the daemon's answer is not a rules change.")
  deps.out(`${look.lines.join("\n")}\nRequest ${plain(id)}, hash ${plain(look.hash)}\n`)
  if (look.status !== "pending") {
    deps.out(`\nThis request is not waiting any more (${plain(look.status)}). ${outcomeWords(look.status, look.outcome)}\n`)
    return 0
  }
  const strict = look.problems.length === 0
  if (!strict) {
    deps.out(`\nThis command cannot show this request as the approval page does, so it will not approve it:\n${look.problems.map(p => `  - ${plain(p)}`).join("\n")}\n`)
  }
  const typed = (await deps.ask(strict ? '\nType "yes" to approve, "no" to refuse; anything else leaves it waiting: ' : '\nType "no" to refuse; anything else leaves it waiting: ')).trim()
  if ((typed !== "yes" || !strict) && typed !== "no") {
    deps.out("Left waiting: nothing was answered.\n")
    return 0
  }
  const decision = typed === "yes" ? "approve" : "deny"
  let answer: { status: number; body: string }
  try { answer = await deps.call(base.origin, endpoint.token, "POST", `${path}/decision`, { decision, hash: look.hash }) } catch (err) { return fail(deps, describeDaemonError(err instanceof Error ? err.message : String(err))) }
  if (answer.status === 409) {
    let code = ""
    try { const p = JSON.parse(answer.body) as { error?: unknown }; code = typeof p.error === "string" ? p.error : "" } catch { /* said below */ }
    return fail(deps, code === "not_pending" ? "this request was answered meanwhile (the phone card, or another terminal): read its state again." : code === "hash_mismatch" ? "the request is not the one that was displayed: run the command again." : "the daemon refused the answer.")
  }
  if (answer.status < 200 || answer.status >= 300) return refused(answer.status, answer.body)
  let outcome: Outcome | undefined
  try { const p = JSON.parse(answer.body) as { outcome?: unknown }; if (isRecord(p.outcome)) outcome = p.outcome } catch { /* none */ }
  deps.out(`${outcomeWords(decision === "approve" ? "approved" : "denied", outcome)}\n`)
  return 0
}
