/**
 * Whether a screen of app A may call tool T of app B through the bridge's
 * `callAppTool`. Pure: it reads the registry and answers; the call itself then
 * takes the route every direct `POST /apps/B/tool-call` takes (B's own
 * gates), so nothing here widens what a local page can already do.
 *
 * The origin is the app of the route the call was posted to. A page declares
 * it, the daemon does not prove it: any page of this daemon's origin can post
 * to any app's route. The declaration limits what a well-behaved screen does
 * and makes the link between two apps visible; it is not a sandbox between
 * local pages. What keeps that safe is the last rule below: a `write` tool
 * only opens if B's own `ui.tools` already lists it, which is the same list a
 * direct anonymous POST to B is held to.
 */

import { isSameApp } from "@agentproto/apps"
import type { AppRegistry, InstalledApp } from "../registry.js"
import { isPageOnly } from "../page-only/index.js"

export type CrossAppRefusalCode =
  | "origin_not_installed"
  | "same_app"
  | "not_declared"
  | "target_not_installed"
  | "not_exposed"
  | "write_not_in_ui_tools"
  | "approve_unsupported"
  | "link_or_device_token"
  | "gateway_verb"
  | "page_only"

export type CrossAppDecision =
  | { readonly ok: true; readonly access: "read" | "write" | "approve" }
  | { readonly ok: false; readonly code: CrossAppRefusalCode; readonly message: string }

const refuse = (code: CrossAppRefusalCode, message: string): CrossAppDecision => ({ ok: false, code, message })

/** Every tool `origin` declares for `targetId`; entries naming the same app under its old and new id are merged. */
function declaredTools(origin: InstalledApp, targetId: string): readonly string[] {
  return (origin.ui?.crossApp ?? []).filter(entry => isSameApp(entry.app, targetId)).flatMap(entry => entry.tools)
}

export function decideCrossAppCall(
  registry: AppRegistry,
  originId: string,
  targetId: string,
  tool: string,
  /** The host can keep an approval request for the human who decides (`cross-app/approval.ts`). Without it an `approve` tool is refused. */
  canKeepApproval = false,
): CrossAppDecision {
  if (tool === "app_tool_call" || tool === "app_link_mint") {
    return refuse("gateway_verb", `"${tool}" is a gateway verb and is never a cross-app target.`)
  }
  const origin = registry.getApp(originId)
  if (!origin) return refuse("origin_not_installed", `app "${originId}" is not installed.`)
  if (isSameApp(originId, targetId)) {
    return refuse("same_app", `"${targetId}" is the calling app itself; use callTool for its own tools.`)
  }
  if (!declaredTools(origin, targetId).includes(tool)) {
    return refuse("not_declared", `app "${originId}" does not declare tool "${tool}" of app "${targetId}" in ui.crossApp.`)
  }
  const target = registry.getApp(targetId)
  if (!target) return refuse("target_not_installed", `app "${targetId}" is not installed.`)
  if (isPageOnly(target, tool)) return refuse("page_only", `tool "${tool}" of app "${targetId}" is reserved to that app's own page.`)
  const entry = target.exposes?.tools?.find(t => t.id === tool)
  if (!entry) return refuse("not_exposed", `app "${targetId}" does not expose tool "${tool}" in exposes.tools.`)
  if (entry.access === "approve") {
    if (!canKeepApproval) {
      return refuse(
        "approve_unsupported",
        `tool "${tool}" of app "${targetId}" is exposed as access: approve, and this host cannot keep the approval request for the human who decides.`,
      )
    }
    return { ok: true, access: "approve" }
  }
  if (entry.access === "write" && !(target.ui?.tools ?? []).includes(tool)) {
    return refuse(
      "write_not_in_ui_tools",
      `tool "${tool}" of app "${targetId}" is exposed as access: write and is not in that app's ui.tools, so a page cannot reach it directly either; the target's author has not opened it to a page.`,
    )
  }
  return { ok: true, access: entry.access === "write" ? "write" : "read" }
}
