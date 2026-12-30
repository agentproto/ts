import type { InboundEndpointStore } from "../messaging/inbound-endpoints.js"

interface EndpointWrite {
  slug: string
  provider: string
  alias: string
  secret?: string
  insecure?: boolean
  stage_approval_webhook_secret?: boolean
}

export function handleInboundEndpointWrite(
  input: EndpointWrite,
  store: InboundEndpointStore,
  isPublicEntry?: () => boolean,
): { isError?: true; content: { type: "text"; text: string }[] } | undefined {
  const refusal = (text: string) => ({ isError: true as const, content: [{ type: "text" as const, text }] })
  if (input.stage_approval_webhook_secret) {
    const staged = input.provider === "telegram" && store.get(input.slug)?.alias === input.alias &&
      !input.insecure && typeof input.secret === "string" && store.stageApprovalWebhook?.(input.slug, input.secret)
    return staged
      ? { content: [{ type: "text", text: "Approval webhook renewal staged." }] }
      : refusal("Approval webhook renewal could not be staged.")
  }
  if (input.insecure && input.secret) return refusal("pass either a secret or insecure: true, not both")
  if (input.insecure && input.provider !== "native" && isPublicEntry?.()) {
    return refusal("insecure endpoints are refused while a public entry is active: set a secret instead")
  }
  return undefined
}
