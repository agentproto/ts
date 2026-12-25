import type { ApprovalItem } from "../types.js"

export const CATEGORIES = [
  "tool", "outbound", "money", "secret", "browser", "code", "install", "authority", "data", "workflow", "review", "other",
] as const
export const CONTROLS = ["host", "harness", "service", "workflow", "none", "unknown"] as const
export const REASONS = [
  "agent-rule", "shared-rule", "declared-default", "no-rule", "exception", "agent-request", "service-request", "unknown",
] as const
export const STATES = [
  "pending", "granted", "delivered", "resumed", "transmitted", "not_applied", "consumed", "denied", "expired", "cancelled", "unknown",
] as const

export function item(over: Partial<ApprovalItem> = {}): ApprovalItem {
  return {
    id: "appr_1",
    title: "Create an access key",
    category: "secret",
    categoryVerified: true,
    state: "pending",
    control: "host",
    reason: "declared-default",
    source: { type: "app", id: "forge", verified: true },
    target: "app:@acme/forge/forge.key_create",
    requester: { kind: "session", sessionId: "sess_fixture" },
    preview: { summary: "A new key works at once.", sections: [{ title: "Limit", text: "60 calls a minute" }] },
    requestedAt: "2026-12-23T10:00:00.000Z",
    expiresAt: "2026-12-23T11:00:00.000Z",
    ...over,
  }
}
