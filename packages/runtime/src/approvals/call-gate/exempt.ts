/**
 * The daemon tools no rule can hold. They are the way an approval is asked for, read, waited on, consumed or
 * answered: if a rule could ask for an approval before the agent may ask for one (or before a human's answer
 * may be written), the first approval could never be opened or answered, and the call would wait for a
 * request nobody can reach. Their own checks apply instead: the requester, the answerer's proof, the delegation.
 * A refusal the host already holds (a deny grant, the action gate) still reaches them.
 */
const NAMES = new Set(["permissions_respond", "permissions_list", "permissions_explain", "workflow_escalation_resolve", "tool_help"])

export const isAnswerTool = (name: string): boolean => name.startsWith("approval_") || NAMES.has(name)
