import { createHash } from "node:crypto"
import { getAuthProfile, type AuthProfile } from "@agentproto/auth"
import type { AutomaticAccessChange, AutomaticAccessKind } from "../sessions/event-bus.js"
import { allowSealedRule } from "../approvals/call-gate/gate.js"

export class AutomaticAccessPending extends Error {}

/** Bind an approval to one stored access, including its wallet and credential handle. */
export function automaticAccessIdentity(profile: AuthProfile): string {
  return createHash("sha256").update(JSON.stringify([
    profile.id, profile.endpoint, profile.routes, profile.method, profile.source,
    profile.credentialRef, profile.subaccount?.kind, profile.subaccount?.id, profile.codexHome,
  ])).digest("base64url")
}

export async function classifyAutomaticAccess(profileRef: string): Promise<{ kind: AutomaticAccessKind; identity: string }> {
  const profile = await getAuthProfile(profileRef)
  if (!profile || profile.disabled) throw new Error("Cannot verify the access profile")
  let kind: AutomaticAccessKind = "unknown"
  if (profile.method === "oauth-bearer" &&
    ((profile.source === "claude-code-oauth" && profile.endpoint === "anthropic") ||
      (profile.source === "codex" && profile.endpoint === "openai"))) {
    kind = "subscription"
  } else if (profile.method === "api-key") {
    if (profile.endpoint === "opencode" || profile.endpoint === "openrouter") kind = "credits"
    else if (profile.credentialRef) kind = "personal-key"
  }
  return { kind, identity: automaticAccessIdentity(profile) }
}

export function automaticAccessApprovalTarget(kind: AutomaticAccessKind, identity: string): string {
  return `action:automatic-access/${kind}/${identity}`
}

export function allowAutomaticAccess(
  change: AutomaticAccessChange,
  configPath: string,
  stateDir: string,
  operator?: string,
): Promise<boolean> {
  return allowSealedRule(change.approvalTarget, configPath, stateDir, operator)
}
