/**
 * `app_link_mint` — the privileged AIP-53 link-token mint. Extracted from
 * app-tools.ts (which the runtime-freeze ratchet keeps from growing) so the
 * tool's schema, validation and the ONE share-link rule live together.
 *
 * The token it mints is Telegram-identity-gated; the permanent device `url`
 * it can also return follows `resolveAppShareLink` (see ./app-links.ts): a
 * paired device's route wins, the token is the fallback.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import { isSameApp, resolveInstalledAppId } from "@agentproto/apps"

import { readLinkPolicy } from "../links/read-settings.js"
import { currentCallerProof } from "../operator-proof/context.js"
import type { AppRegistry } from "../apps/registry.js"
import { currentApprovalPageApp } from "../apps/link-gate.js"
import { mintAppLinkToken, validateGenericLinkClaims } from "../apps/link-token.js"
import { resolveAppShareLink, type AppShareDefaults, type AppShareLink } from "./app-links.js"

const DEFAULT_APP_LINK_TTL_MS = 60 * 60_000
const DEFAULT_APP_LINK_SESSION_TTL_MS = 30 * 60_000

export interface RegisterAppLinkMintToolOptions {
  appRegistry: AppRegistry
  callerSessionId?: string
  /** Defaults for the permanent device route (host wiring). */
  share?: AppShareDefaults | undefined
}

function textResult(body: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(body) }] }
}

function errorResult(text: string): { isError: true; content: { type: "text"; text: string }[] } {
  return { isError: true, content: [{ type: "text", text }] }
}

export function registerAppLinkMintTool(server: McpServer, opts: RegisterAppLinkMintToolOptions): void {
  const share = opts.share
  server.tool(
    "app_link_mint",
    "PRIVILEGED — mint a Telegram-identity-gated AIP-53 link token for an installed app's UI (e.g. the " +
      "link a Telegram bot sends for `@agentproto/session-chat`). The token ALONE never grants access: " +
      "whoever opens it must first pass `POST /apps/:appId/link-auth` with their Telegram Mini App " +
      "`initData`, which the daemon verifies against the stored bot token (telegram_bot_token_set) and " +
      "the exact telegramUserId claimed here — only a matching account exchanges it for a short-lived " +
      "session token that can actually call tools (scoped by the app's `ui.toolScope`) or read that one " +
      "session. The link is about a session (`sessionId`), about anything else the app scopes on " +
      "(`claims`, e.g. `{ approvalId }`), or both: at least one of the two is required. An `approvalId` claim is only accepted for the approval page app. One product rule " +
      "for share links: a paired device's permanent `/d/<route>/apps/<app>/ui/…` route wins (returned as " +
      "`url`); the token is only the fallback. Never put \"app_link_mint\" in an app's `ui.tools` — it is " +
      "refused there and unreachable from any UI's own tool-call surface regardless.",
    {
      appId: z.string().describe("Installed app id — must declare a non-empty `ui.toolScope`."),
      sessionId: z.string().min(1).optional().describe("The session this link is scoped to. Optional when `claims` is given."),
      claims: z
        .record(z.string(), z.string())
        .optional()
        .describe(
          "Extra claims the app's `ui.toolScope` can pin as `$link.<name>` (e.g. `{ approvalId: \"a1\" }`; `approvalId` is only accepted for the approval page app). " +
            "Names: letters, digits, underscores, starting with a letter, 32 characters at most; values 1 to 200 " +
            "characters; 8 claims at most. Reserved names (telegramUserId, botAlias, sessionTtlMs, exp, kind, appId) " +
            "and `sessionId` are refused here.",
        ),
      telegramUserId: z.string().min(1).describe("The Telegram numeric user id (as a string) allowed to open this link."),
      ttlMs: z.number().int().positive().optional().describe("How long the link stays openable before Telegram auth. Default 1 hour."),
      sessionTtlMs: z.number().int().positive().optional().describe("How long the resulting session token lasts once authorized. Default 30 minutes."),
      botAlias: z.string().optional().describe('Telegram bot alias to verify against at link-auth time; default "default".'),
      path: z
        .string()
        .optional()
        .describe("UI sub-path handed back in the permanent device `url` (e.g. `i/default/pad?x=y`). Ignored for the token fallback."),
      deviceId: z
        .string()
        .optional()
        .describe(
          "The paired device's permanent route id (`/d/<deviceId>/…`, the daemon fingerprint). When a device route and a public " +
            "base are known the result carries a permanent `url` — that wins over the token fallback, the one product rule.",
        ),
      publicBase: z
        .string()
        .optional()
        .describe("The daemon's public `https://<fqdn>` origin for the permanent URL. Default: `$AGENTPROTO_PUBLIC_HTTP_ORIGIN`."),
    },
    async ({ appId, sessionId, claims, telegramUserId, ttlMs, sessionTtlMs, botAlias, path, deviceId, publicBase }) => {
      const policy = await readLinkPolicy()
      if (policy.state === "invalid") return errorResult("Fix the host app link policy settings.")
      if (policy.state === "on" && (opts.callerSessionId !== undefined || currentCallerProof()?.kind === "session")) {
        return errorResult("This link is not available.")
      }
      if (policy.state === "on") return errorResult("Open the app in the paired browser.")
      const extraClaims = claims ?? {}
      if (sessionId === undefined && Object.keys(extraClaims).length === 0) {
        return errorResult("app_link_mint: give a `sessionId`, a non-empty `claims` map, or both.")
      }
      const claimsError = validateGenericLinkClaims(extraClaims)
      if (claimsError) return errorResult(`app_link_mint: ${claimsError}`)
      if (extraClaims.approvalId !== undefined && !isSameApp(appId, await currentApprovalPageApp())) {
        return errorResult("app_link_mint: an approval link token is only valid for the approval page app.")
      }
      // A renamed app installed under its other id still mints; the token
      // carries the id the caller named.
      const installedId = resolveInstalledAppId(opts.appRegistry, appId)
      const installed = installedId !== undefined ? opts.appRegistry.getApp(installedId) : undefined
      if (!installed || !installed.ui) {
        return errorResult(`app_link_mint: app "${appId}" is not installed or has no UI.`)
      }
      if (!installed.ui.toolScope || Object.keys(installed.ui.toolScope).length === 0) {
        return errorResult(
          `app_link_mint: app "${appId}" declares no \`ui.toolScope\` — a link token would have no scoped tools to call.`,
        )
      }
      const { token, exp } = mintAppLinkToken({
        appId,
        claims: {
          ...extraClaims,
          ...(sessionId !== undefined ? { sessionId } : {}),
          telegramUserId,
          sessionTtlMs: String(sessionTtlMs ?? DEFAULT_APP_LINK_SESSION_TTL_MS),
          ...(botAlias ? { botAlias } : {}),
        },
        ttlMs: ttlMs ?? DEFAULT_APP_LINK_TTL_MS,
        pendingTelegramAuth: true,
      })
      // ONE product rule (./app-links.ts): a paired device's permanent route
      // is the link a person gets; the token is only the fallback.
      const link: AppShareLink = resolveAppShareLink({
        appId,
        routeId: deviceId ?? share?.shareRouteId,
        publicBase: publicBase ?? share?.sharePublicBase ?? process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN,
        ...(path !== undefined ? { path } : {}),
      })
      return textResult({
        linkToken: token,
        exp,
        appId,
        linkKind: link.kind === "device" ? "device" : "token",
        ...(link.kind === "device"
          ? { url: link.url }
          : { fallbackReason: link.kind === "none" ? link.reason : "no paired device; a tunnel fallback applies" }),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(Object.keys(extraClaims).length > 0 ? { claims: extraClaims } : {}),
        telegramUserId,
      })
    },
  )
}
