import {
  deriveSessionUsage,
  paidCostFor,
  pricingResolverFor,
  type SessionUsage,
  type UsageBilling,
  type UsageComputeInput,
} from "../accounts/usage.js"

/** The descriptor fields usage derivation and billing classification read. */
export interface UsageDescriptorSync {
  activeModel?: string
  model?: string
  auth?: { mode?: string }
  billing?: UsageBilling
  paidCostUsd?: number
  costUsd?: number
  tokensIn?: number
  tokensOut?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  route?: { gateway?: string }
}

/** A `usage_update` frame's usage signals. */
export interface UsageFrameSignals {
  model?: string
  tokensIn?: number
  tokensOut?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  used?: number
  cost?: { amount: number }
}

/** Billing hints for `deriveSessionUsage` from descriptor + optional source. */
export function usageBillingHints(
  desc: UsageDescriptorSync,
  explicit?: UsageBilling,
): Pick<UsageComputeInput, "subscriptionAuth" | "billing"> {
  const billing =
    (explicit && explicit !== "unknown" ? explicit : undefined) ??
    (desc.billing && desc.billing !== "unknown" ? desc.billing : undefined)
  return {
    ...(desc.auth?.mode === "subscription" ? { subscriptionAuth: true } : {}),
    ...(billing ? { billing } : {}),
  }
}

/** Copy a derived snapshot's billing classification onto the descriptor. */
export function stampUsage(
  desc: UsageDescriptorSync,
  usage: Pick<SessionUsage, "costUsd" | "billing" | "paidCostUsd">,
  opts?: { cost?: boolean },
): void {
  if (opts?.cost && usage.costUsd !== undefined) desc.costUsd = usage.costUsd
  if (usage.billing !== undefined) desc.billing = usage.billing
  if (usage.paidCostUsd !== undefined) desc.paidCostUsd = usage.paidCostUsd
}

/** Resolve billing + paid cost after a reader-frame billing update. */
export function applyUsageBilling(desc: UsageDescriptorSync, explicit?: UsageBilling): void {
  if (explicit && explicit !== "unknown") desc.billing = explicit
  if ((!desc.billing || desc.billing === "unknown") && desc.auth?.mode === "subscription") {
    desc.billing = "subscription"
  }
  const paid = paidCostFor(desc.billing, desc.costUsd)
  if (paid !== undefined) desc.paidCostUsd = paid
}

/**
 * Derive live usage from one `usage_update` frame: adapter-reported cost is
 * authoritative, otherwise tokens are priced against the in-repo catalog
 * (using `used` as tokensIn when the frame carries no explicit split).
 */
export function deriveFrameUsage(
  desc: UsageDescriptorSync,
  frame: UsageFrameSignals,
  adapterReportedCost?: boolean,
): SessionUsage {
  const model =
    (typeof frame.model === "string" && frame.model.length > 0 ? frame.model : undefined) ??
    desc.activeModel ??
    desc.model
  const hints = usageBillingHints(desc)
  const input: UsageComputeInput = adapterReportedCost
    ? {
        ...(model !== undefined ? { model } : {}),
        adapterCostUsd: desc.costUsd,
        ...(desc.tokensIn !== undefined ? { tokensIn: desc.tokensIn } : {}),
        ...(desc.tokensOut !== undefined ? { tokensOut: desc.tokensOut } : {}),
        ...(desc.cacheReadTokens !== undefined ? { cacheReadTokens: desc.cacheReadTokens } : {}),
        ...(desc.cacheWriteTokens !== undefined ? { cacheWriteTokens: desc.cacheWriteTokens } : {}),
        ...(desc.reasoningTokens !== undefined ? { reasoningTokens: desc.reasoningTokens } : {}),
        ...hints,
      }
    : {
        ...(model !== undefined ? { model } : {}),
        ...(typeof frame.tokensIn === "number" ? { tokensIn: frame.tokensIn } : {}),
        ...(typeof frame.tokensOut === "number" ? { tokensOut: frame.tokensOut } : {}),
        ...(typeof frame.cacheReadTokens === "number" ? { cacheReadTokens: frame.cacheReadTokens } : {}),
        ...(typeof frame.cacheWriteTokens === "number" ? { cacheWriteTokens: frame.cacheWriteTokens } : {}),
        ...(typeof frame.reasoningTokens === "number" ? { reasoningTokens: frame.reasoningTokens } : {}),
        ...(typeof frame.tokensIn !== "number" &&
        typeof frame.tokensOut !== "number" &&
        typeof frame.used === "number" &&
        frame.used > 0
          ? { tokensIn: frame.used }
          : {}),
        ...hints,
      }
  return deriveSessionUsage(input, pricingResolverFor(desc.route?.gateway))
}
