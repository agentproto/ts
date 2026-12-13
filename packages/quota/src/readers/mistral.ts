import { z } from "zod"
import { buildQuotaStatus } from "../build.js"
import { defineQuotaReader } from "../registry.js"
import type {
  QuotaProfile,
  QuotaReadContext,
  QuotaReadFailure,
  QuotaReader,
  QuotaStatus,
} from "../types.js"

const DEFAULT_BASE_URL = "https://api.mistral.ai"
const DEFAULT_TIMEOUT_MS = 5000

const BUDGET_SCHEMA = z
  .object({
    usage_percentage: z.number().optional(),
    initial_budget: z.number().optional(),
    currency: z.string().optional(),
    reset_at: z.string().optional(),
    windows: z
      .array(
        z
          .object({
            name: z.string().optional(),
            used: z.number().optional(),
            amount: z.number().optional(),
            usage_percentage: z.number().optional(),
            resets_at: z.string().optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough()

type Budget = z.infer<typeof BUDGET_SCHEMA>

export interface MistralQuotaReaderOptions {
  baseUrl?: string
  timeoutMs?: number
}

type BudgetFetch =
  | { ok: true; body: unknown }
  | { ok: false; failure: QuotaReadFailure }

/** GET `${baseUrl}/v1/billing/budget`, mapping every failure to a diagnostic. */
async function getBudgetJson(
  baseUrl: string,
  secret: string,
  ctx: QuotaReadContext,
  timeoutMs: number,
): Promise<BudgetFetch> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onAbort = () => controller.abort()
  ctx.signal?.addEventListener("abort", onAbort)
  try {
    const res = await (ctx.fetchImpl ?? fetch)(`${baseUrl}/v1/billing/budget`, {
      method: "GET",
      headers: { authorization: `Bearer ${secret}`, accept: "application/json" },
      signal: controller.signal,
    })
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        failure: { code: "credential_rejected", message: `Mistral answered HTTP ${res.status}` },
      }
    }
    if (res.status === 429) {
      return { ok: false, failure: { code: "rate_limited", message: "Mistral answered HTTP 429" } }
    }
    if (!res.ok) {
      return {
        ok: false,
        failure: { code: "provider_unreachable", message: `Mistral answered HTTP ${res.status}` },
      }
    }
    try {
      return { ok: true, body: await res.json() }
    } catch {
      return {
        ok: false,
        failure: { code: "no_usable_figures", message: "Mistral billing endpoint answered with a body that is not JSON" },
      }
    }
  } catch {
    return {
      ok: false,
      failure: { code: "provider_unreachable", message: "Mistral billing endpoint unreachable" },
    }
  } finally {
    clearTimeout(timer)
    ctx.signal?.removeEventListener("abort", onAbort)
  }
}

const round2 = (n: number): number => Math.round(n * 100) / 100

/** One monthly window from a budget block, or undefined when it has no usable percentage. */
function monthWindow(id: string, budget: Budget): Record<string, unknown> | undefined {
  const month = budget.windows?.find((w) => w.name === "month") ?? budget.windows?.[0]
  const usedPct = month?.usage_percentage ?? budget.usage_percentage
  if (usedPct === undefined || !Number.isFinite(usedPct)) return undefined
  const clampedUsed = Math.min(100, Math.max(0, usedPct))
  const limit = month?.amount ?? budget.initial_budget
  const used =
    month?.used ??
    (limit !== undefined && Number.isFinite(limit) ? (limit * clampedUsed) / 100 : undefined)
  const resetsAt = month?.resets_at ?? budget.reset_at
  return {
    id,
    remainingPct: 100 - clampedUsed,
    ...(limit !== undefined && Number.isFinite(limit) && used !== undefined
      ? {
          used: round2(used),
          limit: round2(limit),
          remaining: round2(Math.max(0, limit - used)),
          ...(budget.currency ? { unit: budget.currency } : {}),
        }
      : {}),
    ...(resetsAt && !Number.isNaN(Date.parse(resetsAt)) ? { resetsAt } : {}),
  }
}

/**
 * Mistral monthly budget reader: `GET /v1/billing/budget` returns a coding-agent
 * budget (`vibe_budget`) and an API budget (`api_budget`), each with a usage
 * percentage, a monetary cap and a reset date. They are reported as the
 * windows `vibe-month` and `api-month`; a block that is absent or has no usable
 * percentage is left out. The whole read never throws.
 */
export function createMistralQuotaReader(opts?: MistralQuotaReaderOptions): QuotaReader {
  const baseUrl = opts?.baseUrl ?? DEFAULT_BASE_URL
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS

  return defineQuotaReader({
    id: "mistral-budget",
    supports: (profile: QuotaProfile): boolean =>
      profile.endpoint === "mistral" && profile.method === "api-key",
    read: async (
      profile: QuotaProfile,
      ctx: QuotaReadContext,
    ): Promise<QuotaStatus | undefined> => {
      try {
        if (!ctx.resolveCredential) return undefined
        const secret = profile.credentialRef
          ? await ctx.resolveCredential(profile.credentialRef).catch(() => undefined)
          : undefined
        if (!secret) {
          ctx.reportFailure?.({
            code: "credential_missing",
            message: profile.credentialRef
              ? `credential ${profile.credentialRef} could not be resolved`
              : "the profile has no credential reference",
          })
          return undefined
        }

        const fetched = await getBudgetJson(baseUrl, secret, ctx, timeoutMs)
        if (!fetched.ok) {
          ctx.reportFailure?.(fetched.failure)
          return undefined
        }
        const root = z.record(z.string(), z.unknown()).safeParse(fetched.body)
        const windows: unknown[] = []
        if (root.success) {
          for (const [key, id] of [
            ["vibe_budget", "vibe-month"],
            ["api_budget", "api-month"],
          ] as const) {
            const parsed = BUDGET_SCHEMA.safeParse(root.data[key])
            if (!parsed.success) continue
            const window = monthWindow(id, parsed.data)
            if (window) windows.push(window)
          }
        }

        const status = buildQuotaStatus({
          profileRef: profile.profileRef,
          basis: "provider",
          source: "mistral:/v1/billing/budget",
          now: ctx.now,
          windows,
        })
        if (!status) {
          ctx.reportFailure?.({
            code: "no_usable_figures",
            message: "the billing response carried no usable budget",
          })
        }
        return status
      } catch {
        return undefined
      }
    },
  })
}
