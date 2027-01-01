/**
 * The scoped mode of a link-session token: whether one call is inside the app's `ui.toolScope`, and the arguments it runs with. The dispatcher
 * (`tools.ts`) runs exactly what this returns; the capability list (`owner-opening/capabilities.ts`) asks it the same question.
 */

import { LINK_REFUSED_HOST_TOOLS } from "./imported-link-gate.js"
import type { AppToolCallDeps } from "./tools.js"

/**
 * A verified AIP-53 link-SESSION token's claims, paired with the app's own
 * `ui.toolScope` declaration — everything `dispatchAllowlistedAppTool` needs
 * to run in SCOPED mode instead of its normal `ui.tools` allowlist check.
 * Resolved by http-server.ts (`appLinkToolCallAuth`) from the request, never
 * trusted from anywhere else.
 */
export interface AppLinkScope {
  toolScope: Readonly<Record<string, Readonly<Record<string, string>>>>
  claims: Readonly<Record<string, string>>
}

/** The only dependency the scoped checks read: the lookup of a pending permission, which the ownership check needs to answer one. */
export type LinkScopeDeps = Pick<AppToolCallDeps, "findPendingPermission">

/**
 * Per-tool ownership checks for scoped mode, run after the claim-pinned
 * arguments are resolved and before dispatch. For a tool addressed by an
 * opaque id rather than a session argument, `ui.toolScope` has nothing to
 * pin, so the daemon resolves the id itself and refuses one that does not
 * belong to the link's session. Returns an error message, or `undefined`
 * to let the call through. Keys must equal `@agentproto/app`'s
 * `TOOL_SCOPE_OWNERSHIP_CHECKED_TOOLS` (the tools allowed an empty
 * `toolScope` entry); an empty entry for any other tool is refused.
 */
const LINK_OWNERSHIP_CHECKS: Readonly<
  Record<string, (args: Record<string, unknown>, claims: AppLinkScope["claims"], deps: LinkScopeDeps) => string | undefined>
> = {
  // Stricter than the retired session-chat mini-app, which let any pending
  // permission id through: the id must be parked by the linked session.
  // Unknown and foreign ids get the same message, so a link can't probe
  // which ids exist elsewhere.
  permissions_respond: (args, claims, deps) => {
    const id = args.id
    if (typeof id !== "string" || id === "") return `"permissions_respond" needs a string \`id\` under a scoped link token.`
    if (!claims.sessionId) return `scoped link token carries no "$link.sessionId" claim (required by "permissions_respond").`
    if (!deps.findPendingPermission) return `"permissions_respond" is not enabled under a scoped link token (no permission lookup wired).`
    if (deps.findPendingPermission(id)?.sessionId !== claims.sessionId) {
      return `permission "${id}" is not a pending permission of this link's session, refused.`
    }
    return undefined
  },
}

/** Tool ids `LINK_OWNERSHIP_CHECKS` covers (exported for the drift test
 *  against `@agentproto/app`'s `TOOL_SCOPE_OWNERSHIP_CHECKED_TOOLS`). */
export const LINK_OWNERSHIP_CHECKED_TOOL_IDS: readonly string[] = Object.freeze(Object.keys(LINK_OWNERSHIP_CHECKS))

function parseLinkClaimRef(claimRef: string): string | undefined {
  return claimRef.startsWith("$link.") ? claimRef.slice("$link.".length) : undefined
}

export function scopeLinkCall(
  linkScope: AppLinkScope,
  input: { appId: string; tool: string; args?: Record<string, unknown> },
  deps: LinkScopeDeps,
): { args: Record<string, unknown> } | { refusal: string } {
  // The token's own `ui.toolScope` entries are the WHOLE allowlist — no
  // `APP_UI_DISCOVERY_TOOLS` union, no bundled/imported-tool exemption
  // beyond what's declared. A link proves identity for one session; it
  // must not become a parallel allowlist shaped differently from the
  // UI's own.
  const argMap = linkScope.toolScope[input.tool]
  if (!argMap || LINK_REFUSED_HOST_TOOLS.has(input.tool)) {
    return { refusal: `app_tool_call: tool "${input.tool}" is not in app "${input.appId}"'s ui.toolScope — refused under a scoped link token.` }
  }
  const scopedArgs: Record<string, unknown> = { ...(input.args ?? {}) }
  for (const [argName, claimRef] of Object.entries(argMap)) {
    const claimName = parseLinkClaimRef(claimRef)
    const claimValue = claimName ? linkScope.claims[claimName] : undefined
    if (claimValue === undefined) {
      return { refusal: `app_tool_call: scoped link token carries no claim for "${claimRef}" (required by "${input.tool}"'s "${argName}" argument).` }
    }
    if (scopedArgs[argName] === undefined) {
      scopedArgs[argName] = claimValue
    } else if (scopedArgs[argName] !== claimValue) {
      return { refusal: `app_tool_call: argument "${argName}" does not match this link's "${claimRef}" claim — refused.` }
    }
  }
  const ownershipCheck = Object.hasOwn(LINK_OWNERSHIP_CHECKS, input.tool) ? LINK_OWNERSHIP_CHECKS[input.tool] : undefined
  if (ownershipCheck) {
    const refusal = ownershipCheck(scopedArgs, linkScope.claims, deps)
    if (refusal) return { refusal: `app_tool_call: ${refusal}` }
  } else if (Object.keys(argMap).length === 0) {
    // `defineApp` only lets an ownership-checked tool declare `{}`; an
    // empty entry reaching here otherwise would grant the tool with no
    // constraint at all, so fail closed.
    return { refusal: `app_tool_call: tool "${input.tool}" has an empty ui.toolScope entry and no daemon ownership check, refused under a scoped link token.` }
  }
  return { args: scopedArgs }
}
