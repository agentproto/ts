/** One decision through the daemon's approval cards surface, every request signed by `daemonFetch`: list the request's card for its one-time ticket, then decide. */

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

import { daemonFetch } from "./_daemon-helpers.js"

const textOf = (result: unknown): string => ((result as { content?: Array<{ text?: string }> }).content ?? []).map(c => c.text ?? "").join("")

export async function decideByCard(base: string, token: string | undefined, id: string, decision: "approve" | "deny"): Promise<{ ok: boolean; message?: string }> {
  const client = new Client({ name: "agentproto-approvals-confirm", version: "1" })
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp?surface=approval-cards`), {
    fetch: (input, init) => daemonFetch(String(input), init),
    ...(token ? { requestInit: { headers: { authorization: `Bearer ${token}` } } } : {}),
  })
  try {
    await client.connect(transport)
    const listed = await client.callTool({ name: "approval_card_list", arguments: { approvalId: id } })
    if (listed.isError === true) return { ok: false, message: textOf(listed) }
    let ticket: unknown
    try { ticket = (JSON.parse(textOf(listed)) as { approvals?: Array<{ ticket?: unknown }> }).approvals?.[0]?.ticket } catch { /* said below */ }
    if (typeof ticket !== "string") return { ok: false, message: "the daemon gave no card for this request." }
    const decided = await client.callTool({ name: "approval_card_decide", arguments: { approvalId: id, decision, ticket } })
    return decided.isError === true ? { ok: false, message: textOf(decided) } : { ok: true }
  } finally {
    await client.close().catch(() => undefined)
  }
}
