import { hasDuplicateKey } from "../access/json-keys.js"

export type LinkPolicy =
  | { state: "off" | "invalid" }
  | { state: "on"; overrides: Readonly<Record<string, unknown>> }

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function linkPolicyOf(apps: unknown): LinkPolicy {
  if (!object(apps)) return { state: "off" }
  const policy = apps.linkPolicy
  if (policy === undefined) return { state: "off" }
  if (!object(policy) || Object.keys(policy).some(key => key !== "enabled" && key !== "overrides")) {
    return { state: "invalid" }
  }
  if ((policy.enabled !== undefined && typeof policy.enabled !== "boolean") ||
      (policy.overrides !== undefined &&
        (!object(policy.overrides) || Object.values(policy.overrides).some(route => route !== "end-to-end-only")))) {
    return { state: "invalid" }
  }
  if (policy.enabled !== true) return { state: "off" }
  return { state: "on", overrides: policy.overrides ?? {} }
}

export function telegramPolicyRefusal(policy: LinkPolicy, appId: string, route: unknown, sameApp: (a: string, b: string) => boolean = (a, b) => a === b): string | undefined {
  if (policy.state === "off") return undefined
  if (policy.state !== "on") return "Fix the host app link policy settings."
  if (route !== "telegram-allowed" || Object.keys(policy.overrides).some(key => sameApp(key, appId))) {
    return "Open it in the paired browser."
  }
  return undefined
}

export function linkPolicyOfFile({ config, raw }: { config?: unknown; raw: string | null }): LinkPolicy {
  const mentioned = raw?.includes("linkPolicy") === true
  if (config === undefined) return { state: mentioned ? "invalid" : "off" }
  if (!object(config)) return { state: "off" }
  if (Object.hasOwn(config, "linkPolicy")) return { state: "invalid" }
  const apps = object(config.apps) ? config.apps : undefined
  const parsedMention = apps !== undefined && Object.hasOwn(apps, "linkPolicy")
  if (raw !== null && (mentioned || parsedMention || raw.includes("\\")) &&
      hasDuplicateKey(raw, config) && (mentioned || parsedMention || hasEscapedPolicyKey(raw))) {
    return { state: "invalid" }
  }
  return linkPolicyOf(apps)
}

/** A duplicate can hide a key whose spelling was escaped in the JSON text. */
function hasEscapedPolicyKey(raw: string): boolean {
  for (const [literal, colon] of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?/g)) {
    if (colon && literal.includes("\\") && JSON.parse(literal.slice(0, -1)) === "linkPolicy") return true
  }
  return false
}

export function parseLinkPolicyText(raw: string): { parsed: boolean; policy: LinkPolicy } {
  let config: unknown
  try { config = JSON.parse(raw) } catch { /* The raw text still establishes whether the policy is mentioned. */ }
  return { parsed: config !== null && typeof config === "object" && !Array.isArray(config), policy: linkPolicyOfFile({ config, raw }) }
}

export function linkPolicyOfText(raw: string): LinkPolicy {
  return parseLinkPolicyText(raw).policy
}

export const INVALID_LINK_POLICY_WRITE = "Fix apps.linkPolicy in config.json by hand before writing configuration."
