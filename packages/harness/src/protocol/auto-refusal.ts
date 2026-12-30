/**
 * What the daemon says, and records, when it refuses a claude-code permission
 * request without asking anyone. A plain `reject_once` reaches the model as
 * "User refused permission to run tool", so it believes a person said no and
 * gives up. The adapter has no field for a text on a refusal; a JSON-RPC error
 * on `session/request_permission` reaches the model as
 * `Tool permission request failed: Error: <message>`, and the call does not run.
 */

/**
 * What the request shows: the classifier handing a call over, an ordinary check
 * recognised by its wording, or neither (no reason, or one not known here).
 */
export type AutoRefusalCause = "classifier" | "permission-check" | "unrecognised"

/** The classifier's reasons, as Claude Code words them. */
const CLASSIFIER_REASON = /^Reason: .*(?:actions were blocked|auto mode|action was declined earlier|earlier request got no answer)/is

/** The ordinary checks recognised as such. A wording missing here only gets the stricter text. */
const CHECK_REASON =
  /^Reason: (?:A nested command in this command can't be checked before it runs$|.* resolves through a symlink to |Claude requested permissions to write to .*, but you haven't granted it yet\.$)/s

const HEAD = "Automatic refusal by the agentproto daemon. Nobody was asked: this is not a person saying no."

const REPORT = "report it to your parent session, or say so in your reply if you have none"

/**
 * No text gives a way to get past what stopped the call, nor repeats the check's
 * own wording: only the cause, and what to do if the action is the one asked for.
 */
const ADVICE: Record<AutoRefusalCause, string> = {
  classifier:
    "Cause: the auto mode classifier handed this call over (it blocked it, or could not check it), and the daemon does not approve it in the user's place. " +
    `Do not look for another way to get the same effect: ${REPORT}.`,
  unrecognised:
    "Cause: not one this daemon recognises, so it is treated like a call the auto mode classifier stopped. " +
    `Do not look for another way to get the same effect: ${REPORT}.`,
  "permission-check":
    "Cause: a permission check on this call (a tool safety check or a permission rule), and the daemon does not approve it. " +
    `If this action is the one you were asked to do, use absolute paths and one command per call; otherwise ${REPORT}.`,
}

/** The explanation claude-agent-acp adds to a request for a client that declares the AIR extension. */
export function permissionReason(params: unknown): string | undefined {
  const meta = (params as { _meta?: { jetbrains?: { air?: { permission?: { description?: unknown } } } } })._meta
  const description = meta?.jetbrains?.air?.permission?.description
  return typeof description === "string" ? description : undefined
}

export function autoRefusalCause(params: unknown): AutoRefusalCause {
  const reason = permissionReason(params) ?? ""
  if (CLASSIFIER_REASON.test(reason)) return "classifier"
  return CHECK_REASON.test(reason) ? "permission-check" : "unrecognised"
}

/** The text the agent reads in place of the tool's result. */
export function autoRefusalMessage(cause: AutoRefusalCause): string {
  return `${HEAD} ${ADVICE[cause]}`
}

/**
 * A value from the agent, as one word of the log line: it can neither add a field
 * nor start another line.
 */
function logWord(value: unknown): string {
  return typeof value === "string" && value !== "" ? value.slice(0, 128).replace(/[^\w.:-]/g, "_") : "unknown"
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
  acpSessionId: unknown
  mode: string | undefined
}): void {
  console.warn(
    `[acp] permission refused without asking: cause=${entry.cause} tool=${logWord(entry.tool)} ` +
      `session=${logWord(entry.daemonSessionId)} acpSession=${logWord(entry.acpSessionId)} mode=${logWord(entry.mode)}`,
  )
}
