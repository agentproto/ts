/**
 * MCP tool `quota_status` — live provider quota for a named auth profile
 * (AIP-67).
 *
 * One tool, one shape: the `QuotaStatus` from `@agentproto/quota`
 * (basis, windows with `remainingPct`, credits when the provider reports
 * them) read through its `QuotaReaderRegistry`. Read-only, never fabricates
 * a figure — a negative is an explicit result (see the error codes), never a
 * zero dressed up as data.
 *
 * Profile resolution: pass `profileRef`, or omit it to read the quota of the
 * CALLING session's own access profile (`SessionDescriptor.accessProfile`,
 * the same "current session" context every other tool resolves from the
 * `?callerSessionId=` query — wired in index.ts).
 *
 * `refresh` is accepted as a documented hint only: there is no cache layer,
 * every call already reads live from the provider.
 */

import { spawn } from "node:child_process"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import {
  KeychainStore,
  getAuthProfile,
  readCodexLogin,
  resolveCodexHome,
  type AuthProfile,
  type CodexLoginInfo, profileSlot } from "@agentproto/auth"
import { createAccountHealthStore, reconcileHealthFromQuota, type AccountHealthStore } from "./health.js"
import {
  AntigravityUsageError,
  QuotaReaderRegistry,
  createAnthropicOAuthQuotaReader,
  createAntigravityQuotaReader,
  createCodexQuotaReader,
  createMistralQuotaReader,
  createMoonshotQuotaReader,
  createOpenRouterQuotaReader,
  type QuotaProfile,
  type QuotaReadFailure,
  type QuotaStatus,
} from "@agentproto/quota"

/**
 * Build the registry `quota_status` reads through. Registration order is
 * precedence: the first reader whose `supports()` claims a profile wins.
 *
 * Anthropic subscriptions (`oauth-bearer`) are read by a fetching reader that
 * probes once and parses the `anthropic-ratelimit-unified-*` headers. Codex
 * subscriptions (source `codex`) are read from the ChatGPT usage endpoint with
 * the login in the profile's Codex home (`readCodexLogin` is injectable; the
 * default reads `<home>/auth.json`). Google profiles are read through the
 * Antigravity CLI's own `usage` command, which uses its own OS login (the
 * profile's OAuth credential is never touched). Mistral API-key profiles are
 * read from the billing budget endpoint (monthly coding-agent and API budgets).
 */
export function createQuotaReaderRegistry(
  opts: {
    readCodexLogin?: (codexHome: string) => Promise<CodexLoginInfo | undefined>
    /** Override the Antigravity usage probe (tests). Defaults to spawning
     *  `agy usage --json`. */
    readAntigravityUsageJson?: () => Promise<unknown>
  } = {},
): QuotaReaderRegistry {
  const readLogin = opts.readCodexLogin ?? readCodexLogin
  const readAntigravityUsageJson = opts.readAntigravityUsageJson ?? spawnAntigravityUsageJson
  return new QuotaReaderRegistry()
    .register(createOpenRouterQuotaReader())
    .register(createMoonshotQuotaReader())
    .register(createMistralQuotaReader())
    .register(createAnthropicOAuthQuotaReader())
    .register(createAntigravityQuotaReader({ readUsageJson: readAntigravityUsageJson }))
    .register(
      createCodexQuotaReader({
        readLogin: async (p) => {
          const info = await readLogin(resolveCodexHome(p.codexHome))
          return info ? { accessToken: info.accessToken, ...(info.accountId ? { accountId: info.accountId } : {}) } : undefined
        },
      }),
    )
}

const ANTIGRAVITY_USAGE_TIMEOUT_MS = 5000

/**
 * Run `agy usage --json` (argv, no shell) and return the parsed JSON. Bounded
 * by a timeout and never throws an untyped error: a missing binary, a timeout
 * or a non-zero exit becomes an `AntigravityUsageError` with the right code so
 * the reader can report an honest negative instead of a fabricated figure.
 */
function spawnAntigravityUsageJson(): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn("agy", ["usage", "--json"], { stdio: ["ignore", "pipe", "pipe"] })
    } catch (err) {
      reject(new AntigravityUsageError("provider_unreachable", `Could not run the Antigravity usage command (${(err as Error).message}).`))
      return
    }
    let stdout = ""
    let stderr = ""
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const timer = setTimeout(() => {
      child.kill("SIGTERM")
      finish(() =>
        reject(new AntigravityUsageError("provider_unreachable", "The Antigravity usage command timed out.")),
      )
    }, ANTIGRAVITY_USAGE_TIMEOUT_MS)
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.once("error", (err) => {
      finish(() =>
        reject(
          new AntigravityUsageError(
            "provider_unreachable",
            `Could not run the Antigravity usage command (${err.message}).`,
          ),
        ),
      )
    })
    child.once("close", (code) => {
      if (code !== 0) {
        const lower = stderr.toLowerCase()
        const authIssue = /auth|login|sign.?in|credential|not logged/.test(lower)
        finish(() =>
          reject(
            new AntigravityUsageError(
              authIssue ? "credential_missing" : "provider_unreachable",
              authIssue
                ? "The Antigravity CLI is not authenticated; log in with `agy` first."
                : `The Antigravity usage command exited with code ${code ?? "unknown"}.`,
            ),
          ),
        )
        return
      }
      try {
        finish(() => resolve(JSON.parse(stdout)))
      } catch {
        finish(() =>
          reject(
            new AntigravityUsageError(
              "no_usable_figures",
              "The Antigravity usage command did not return valid JSON.",
            ),
          ),
        )
      }
    })
  })
}

/** One module-level default: the readers are stateless, construction is cheap. */
let defaultRegistry: QuotaReaderRegistry | undefined
function sharedRegistry(): QuotaReaderRegistry {
  defaultRegistry ??= createQuotaReaderRegistry()
  return defaultRegistry
}

/** Read the profile's stored secret from the keychain. Never throws: a locked
 *  or missing entry resolves to `undefined` (AIP-67: unknown, not an error
 *  fabricated by the credential path). */
async function keychainSecret(ref: string): Promise<string | undefined> {
  try {
    const stored = await new KeychainStore().read(profileSlot(ref))
    return stored && stored.value !== "" ? stored.value : undefined
  } catch {
    return undefined
  }
}

export interface QuotaStatusDeps {
  /** Look up an auth profile by id. Defaults to `@agentproto/auth`'s store. */
  getProfile?: (ref: string) => Promise<AuthProfile | undefined>
  /** Resolve a profile's keychain credentialRef to a secret. Defaults to the
   *  OS keychain. */
  resolveCredential?: (ref: string) => Promise<string | undefined>
  registry?: QuotaReaderRegistry
  /** Read a Codex login from a home directory. Defaults to `<home>/auth.json`. */
  readCodexLogin?: (codexHome: string) => Promise<CodexLoginInfo | undefined>
  fetchImpl?: typeof fetch
  now?: () => Date
  /** The calling session's own access-profile ref, when it has one. Used only
   *  when the caller omitted `profileRef`. */
  currentProfileRef?: () => string | undefined
  /** Account health store a successful read reconciles into (a window at 0 %
   *  closes the account until its `resetsAt`; headroom reopens it). Defaults
   *  to `~/.agentproto/account-health.json`. */
  accountHealth?: AccountHealthStore
}

/** Explicit negatives — never a thrown error, never a fabricated figure. */
export type QuotaStatusErrorCode =
  | "profile_ref_required"
  | "profile_not_found"
  | "no_reader"
  | "credential_missing"
  | "credential_rejected"
  | "rate_limited"
  | "provider_unreachable"
  | "reader_returned_nothing"

export type QuotaStatusResult =
  | { ok: true; status: QuotaStatus }
  | { ok: false; error: QuotaStatusErrorCode; message: string }

/**
 * Core of `quota_status`, transport-free so tests and other runtime surfaces
 * can call it without an MCP server. Never throws.
 */
export async function readQuotaStatus(
  input: { profileRef?: string; refresh?: boolean },
  deps: QuotaStatusDeps = {},
): Promise<QuotaStatusResult> {
  const profileRef = input.profileRef ?? deps.currentProfileRef?.()
  if (!profileRef) {
    return {
      ok: false,
      error: "profile_ref_required",
      message:
        "No profileRef given and the calling session has no access profile to fall back to. " +
        "Pass profileRef (an id from auth_profile_list).",
    }
  }

  const profile = await (deps.getProfile ?? getAuthProfile)(profileRef)
  if (!profile) {
    return {
      ok: false,
      error: "profile_not_found",
      message: `No auth profile with id "${profileRef}" (see auth_profile_list).`,
    }
  }

  const quotaProfile: QuotaProfile = {
    profileRef: profile.id,
    endpoint: profile.endpoint,
    method: profile.method,
    ...(profile.credentialRef !== undefined ? { credentialRef: profile.credentialRef } : {}),
    ...(profile.source !== undefined ? { source: profile.source } : {}),
    ...(profile.codexHome !== undefined ? { codexHome: profile.codexHome } : {}),
    ...(profile.subaccount?.kind === "workspace" ? { workspaceId: profile.subaccount.id } : {}),
  }

  const registry =
    deps.registry ??
    (deps.readCodexLogin ? createQuotaReaderRegistry({ readCodexLogin: deps.readCodexLogin }) : sharedRegistry())
  if (!registry.find(quotaProfile)) {
    return {
      ok: false,
      error: "no_reader",
      message:
        `No registered quota reader serves endpoint "${profile.endpoint}" / method "${profile.method}" ` +
        "on this profile. Readers are registered by endpoint; an unsupported profile has no quota surface here.",
    }
  }

  let failure: QuotaReadFailure | undefined
  const status = await registry.read(quotaProfile, {
    reportFailure: (f) => {
      failure ??= f
    },
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    resolveCredential: deps.resolveCredential ?? keychainSecret,
  })
  if (!status) {
    const reported = failure as QuotaReadFailure | undefined
    if (reported && reported.code !== "no_usable_figures") {
      return { ok: false, error: reported.code, message: reported.message }
    }
    return {
      ok: false,
      error: "reader_returned_nothing",
      message:
        `The quota reader for "${profile.endpoint}" could not produce a status (bad credential, ` +
        "unreachable provider, or a response with no usable figures). Unknown, not zero.",
    }
  }
  await reconcileHealthFromQuota(
    deps.accountHealth ?? createAccountHealthStore(),
    profile.id,
    status.windows.map(w => ({ remainingPct: w.remainingPct, ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}) })),
    (deps.now ?? (() => new Date()))().getTime(),
    status.basis === "probe" ? "probe" : "provider",
  )
  return { ok: true, status }
}

export function registerQuotaStatusTool(
  server: McpServer,
  deps: QuotaStatusDeps = {},
): void {
  server.tool(
    "quota_status",
    "Live provider quota for a named auth profile (AIP-67). Returns one " +
      "status: `basis` (where the figures came from), `windows` (" +
      "remainingPct 0-100, used/limit/remaining/unit, resetsAt), and " +
      "`credits` when the provider reports a balance. Omit `profileRef` to " +
      "read the calling session's own access profile. Never bills and has no " +
      "provider-side effect; unknowns are omitted, never fabricated. A reading " +
      "with a window at 0 and a `resetsAt` also closes that account in the local " +
      "account health file (and headroom reopens it): see account_health_list. `refresh` " +
      "is a documented hint only — there is no cache, every call is live.",
    {
      profileRef: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Auth-profile id to read quota for (an id from auth_profile_list). " +
            "Omit to use this session's own access profile.",
        ),
      refresh: z
        .boolean()
        .optional()
        .describe(
          "Hint that a live re-read is wanted. Accepted and ignored: " +
            "nothing is cached, so every call already reads live.",
        ),
    },
    async (input) => {
      const result = await readQuotaStatus(input, deps)
      if (result.ok) {
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result.status) }],
        }
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ error: result.error, message: result.message }),
          },
        ],
        isError: true as const,
      }
    },
  )
}
