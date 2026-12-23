import type { AnonymousMessageApprovalDetail } from "../messaging/message-tools.js"
import type { ApprovalsEngine } from "./engine.js"

/**
 * `ask` for an identity-less send: park it on a human approval. The requester
 * is the operator (an unidentified client is operator context, the same rule
 * the approval tools use); the send still goes out as the anonymous
 * `claude-code`, never as any session.
 */
export function anonymousMessageApprover(engine: ApprovalsEngine): (detail: AnonymousMessageApprovalDetail) => Promise<boolean> {
  return async detail => {
    const record = engine.request(
      {
        kind: "message_send", target: "agentproto/message_send", facts: { attested: true },
        title: `Allow anonymous message from claude-code to ${detail.to}?`,
        preview: { sender: "claude-code", to: detail.to, kind: detail.kind, text: detail.text.slice(0, 2000) },
        payload: { to: detail.to, kind: detail.kind, urgency: detail.urgency, text: detail.text },
        expiresAt: new Date(Date.now() + 45_000).toISOString(),
      },
      { operator: true },
    )
    const settled = await engine.wait(record.id, 45_000)
    return settled?.status === "approved"
  }
}
