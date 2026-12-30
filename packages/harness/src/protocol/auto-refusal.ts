/**
 * What the daemon says, and records, when it refuses a claude-code permission
 * request without asking anyone. A plain `reject_once` reaches the model as
 * "User refused permission to run tool", so it believes a person said no and
 * gives up. The adapter has no field for a text on a refusal; a JSON-RPC error
 * on `session/request_permission` reaches the model as
 * `Tool permission request failed: Error: <message>`, and the call does not run.
 */

/** Which of the two the request shows: the classifier handing a call over, or any other permission check. */
export type AutoRefusalCause = "classifier" | "permission-check"

/** The reasons of a request that stands in for the auto mode classifier, as Claude Code words them. */
const CLASSIFIER_REASON = /^Reason: (?:\d+ (?:consecutive )?actions were blocked|Auto mode )/

/** How much of the check's own wording is handed back to the agent. */
const REASON_LIMIT = 300

const HEAD = "Automatic refusal by the agentproto daemon. Nobody was asked: this is not a person saying no."

const REPORT = "report it to your parent session, or say so in your reply if you have none"

const ADVICE: Record<AutoRefusalCause, string> = {
  classifier:
    "Cause: the auto mode classifier handed this call over (it blocked it, or could not check it), and the daemon does not approve it in the user's place. " +
    `Do not look for another way to get the same effect: ${REPORT}.`,
  "permission-check":
    "Cause: a permission check on this call (usually a tool safety check, sometimes a permission rule), and the daemon does not approve it. " +
    "For ordinary work, these forms usually need no permission: absolute paths; no `cd` followed by a redirection; " +
    "a longer script written to a file in the working directory instead of inlined. " +
    "Never use them to get past what a check protects (a removal, a settings or credentials file, a path outside the working directory). " +
    `If the call needs that, or is refused again, ${REPORT}.`,
}

/** The explanation claude-agent-acp adds to a request for a client that declares the AIR extension. */
export function permissionReason(params: unknown): string | undefined {
  const meta = (params as { _meta?: { jetbrains?: { air?: { permission?: { description?: unknown } } } } })._meta
  const description = meta?.jetbrains?.air?.permission?.description
  return typeof description === "string" ? description : undefined
}

export function autoRefusalCause(params: unknown): AutoRefusalCause {
  return CLASSIFIER_REASON.test(permissionReason(params) ?? "") ? "classifier" : "permission-check"
}

/** The text the agent reads in place of the tool's result. */
export function autoRefusalMessage(params: unknown): string {
  const text = `${HEAD} ${ADVICE[autoRefusalCause(params)]}`
  const reason = permissionReason(params)?.replace(/^Reason: /, "").slice(0, REASON_LIMIT)
  return reason ? `${text}\nThe check said: ${reason}` : text
}

/**
 * One line in the daemon's log per refusal, to count them: the cause, the tool
 * and the sessions. Never the call's input, nor the check's wording, which can
 * quote it.
 */
export function logAutoRefusal(entry: {
  cause: AutoRefusalCause
  tool: string | undefined
  daemonSessionId: string | undefined
  acpSessionId: string | undefined
  mode: string | undefined
}): void {
  console.warn(
    `[acp] permission refused without asking: cause=${entry.cause} tool=${entry.tool ?? "unknown"} ` +
      `session=${entry.daemonSessionId ?? "unknown"} acpSession=${entry.acpSessionId ?? "unknown"} mode=${entry.mode ?? "unknown"}`,
  )
}
