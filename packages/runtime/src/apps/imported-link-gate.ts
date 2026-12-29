/**
 * An `imported:` tool reached through a link-session token's `ui.toolScope` is a call from a phone, not the operator at the machine. Three things
 * hold for every such call, and one more for a token obtained with an owner key (the owner opening's session link, `ownerKeyBound`):
 *
 *   - the call reaches the imported-call guard with an identity, `app-link:<account>` (or `owner-opening:<account>` for an owner-key token): what
 *     would ask a human is refused, a `bypass` line never applies and `x-client-resolve` is not used;
 *   - the alias must be bound to the app of the token in the imports file (`importAliasOwner`), as for the owner's key;
 *   - the host tools that call imports by name (`mcp_imported_call`, `mcp_app_tool_call`) are refused under any link token;
 *   - an owner-key token also needs the operator's agreement (`apps.ownerOpening.importedOpen`) for that exact tool.
 *
 * `ui.toolScope` stays the allowlist and pins arguments as before. This acts on every app that lists an imported tool in its `toolScope`: where
 * `approvals.rules` exists and says nothing about that tool, the call is refused (it would have asked the operator).
 */

import { isSameApp } from "@agentproto/apps"

import { loadImportedMcps } from "../mcp/imports.js"
import { importAliasOwner } from "./owner-opening/facts.js"
import { readOwnerOpeningFromConfig } from "./owner-opening/settings.js"

/** Host tools no link token reaches, whatever its `toolScope` says: they call an import by name. */
export const LINK_REFUSED_HOST_TOOLS: ReadonlySet<string> = new Set(["mcp_imported_call", "mcp_app_tool_call"])

export type ImportedLinkGate = { readonly subject: string | undefined } | { readonly refusal: string }

/** The identity and the checks of one imported call: `unidentifiedCaller` is the owner's key's own subject (it never goes through here with a link scope). */
export async function importedLinkGate(
  input: { readonly appId: string; readonly tool: string },
  unidentifiedCaller: string | undefined,
  linkClaims: Readonly<Record<string, string>> | undefined,
): Promise<ImportedLinkGate> {
  if (unidentifiedCaller !== undefined || linkClaims === undefined) return { subject: unidentifiedCaller }
  const rest = input.tool.slice("imported:".length)
  const slash = rest.indexOf("/")
  const alias = rest.slice(0, slash)
  const name = rest.slice(slash + 1)
  const owner = importAliasOwner(await loadImportedMcps().catch(() => ({ version: 1 as const, imports: [] })), alias)
  if (owner === undefined || !isSameApp(owner, input.appId)) return { refusal: `app_tool_call: imported tool "${input.tool}" is not bound to app "${input.appId}".` }
  const account = linkClaims.telegramUserId ?? "link-session"
  if (linkClaims.ownerKeyBound === undefined) return { subject: `app-link:${account}` }
  const setting = await readOwnerOpeningFromConfig()
  const grant = setting.state === "on" ? setting.importedOpen?.get(input.appId) ?? [...(setting.importedOpen ?? [])].find(([id]) => isSameApp(id, input.appId))?.[1] : undefined
  if (grant === undefined || grant.alias !== alias || !grant.tools.includes(name)) return { refusal: `app_tool_call: imported tool "${input.tool}" is not agreed by the operator for this session link.` }
  return { subject: `owner-opening:${account}` }
}
