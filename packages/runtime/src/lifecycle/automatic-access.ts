import { createHash } from "node:crypto"
import { getAuthProfile, type AuthProfile } from "@agentproto/auth"
import type { AutomaticAccessChange, AutomaticAccessKind } from "../sessions/event-bus.js"
import { resolvePolicy } from "../approvals/rules/resolve.js"
import { readRulesNow } from "../approvals/call-gate/rules-read.js"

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

export async function allowAutomaticAccess(
  change: AutomaticAccessChange,
  configPath: string,
  stateDir: string,
  operator?: string,
): Promise<boolean> {
  const target = change.approvalTarget
  if (target === undefined) return false
  const loaded = await readRulesNow(configPath, stateDir)
  if (loaded === "unreadable" || loaded.sealMissing || loaded.input.reports?.length) return false
  const decision = resolvePolicy({
    agent: operator ? { operator } : {},
    call: { target },
    rules: loaded.input,
  })
  return decision.verdict === "allow" && decision.source === "sealed" &&
    decision.ruleIds.length === 1 && decision.ruleIds[0]?.endsWith(`:${target}`) === true
}
