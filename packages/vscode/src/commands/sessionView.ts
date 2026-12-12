/**
 * VS Code wiring for the Session Chat app routing — the impure half of
 * sessionView.logic.ts. Owns the browser-opener ladder (Integrated Browser →
 * Simple Browser → env.openExternal) used for every chat-route open.
 */

import * as vscode from "vscode"

import type { DaemonClient } from "../client/daemonClient.js"
import type { SessionDescriptor } from "../client/types.js"
import { getConfig } from "../config.js"
import {
  chatReuseUrlFilter,
  chatUrl,
  installedSessionChatApp,
  installedSessionChatAppId,
  resolveSessionOpen,
} from "./sessionView.logic.js"

/** Read the per-open setting — deliberately NOT part of getConfig()/
 *  RELOAD_REQUIRED_KEYS: switching it doesn't invalidate the daemon client. */
export function getSessionView(): "chat" | "builtin" | "chat-panel" {
  const v = vscode.workspace.getConfiguration("agentproto").get<string>("sessionView")
  return v === "builtin" || v === "chat-panel" ? v : "chat"
}

/** VS Code's Integrated Browser. `simpleBrowser.api.open` forwards here when
 *  it exists, but without a `reuseUrlFilter` — so going through it opens a
 *  new browser tab on every session click. */
const INTEGRATED_BROWSER_OPEN = "workbench.action.browser.open"

/** Integrated Browser (reusing the open session-chat tab: navigated to the
 *  clicked session, then focused) → Simple Browser (older VS Code; a single
 *  view that navigates in place) → OS browser. */
export async function openChatUrl(
  url: string,
  sessionId: string,
  appId?: string,
): Promise<void> {
  try {
    const commands = await vscode.commands.getCommands(true)
    if (commands.includes(INTEGRATED_BROWSER_OPEN)) {
      await vscode.commands.executeCommand(INTEGRATED_BROWSER_OPEN, {
        url,
        reuseUrlFilter: chatReuseUrlFilter(getConfig().daemonUrl, appId),
      })
      return
    }
    let opened = false
    try {
      await vscode.commands.executeCommand("simpleBrowser.api.open", url)
      opened = true
    } catch {
      opened = false
    }
    if (!opened) await vscode.env.openExternal(vscode.Uri.parse(url))
  } catch (err) {
    void vscode.window.showErrorMessage(
      `Open session '${sessionId}' in the chat UI failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

/**
 * The session-open funnel's chat decision. Resolves the route against the
 * daemon's installed apps and the `agentproto.sessionView` setting:
 * chat → open the deep-linked standalone UI, return "chat"; otherwise the
 * caller opens the builtin transcript panel (silent fallback).
 */
export async function openSessionViaChat(
  client: DaemonClient,
  session: Pick<SessionDescriptor, "id">,
  openChatPanel?: () => void,
): Promise<"chat" | "builtin" | "chat-panel"> {
  let apps: Awaited<ReturnType<DaemonClient["listApps"]>> = []
  try {
    apps = await client.listApps()
  } catch {
    apps = []
  }
  const route = resolveSessionOpen(apps, getSessionView(), getConfig().daemonUrl, session.id)
  if (route.kind === "chat") {
    await openChatUrl(route.url, session.id, installedSessionChatAppId(apps))
    return "chat"
  }
  if (route.kind === "chat-panel") {
    openChatPanel?.()
    return "chat-panel"
  }
  return "builtin"
}

/**
 * `agentproto.openSessionInChat` — ALWAYS the chat UI, bypassing the
 * setting. When the app isn't installed, say so once and open the builtin
 * panel instead (an explicit command earns a message; automatic routing
 * stays silent — sessionView.logic.ts).
 */
export async function openSessionInChat(
  client: DaemonClient,
  session: SessionDescriptor,
  openBuiltin: () => void,
): Promise<void> {
  let apps: Awaited<ReturnType<DaemonClient["listApps"]>> = []
  let listed = true
  try {
    apps = await client.listApps()
  } catch {
    apps = []
    listed = false
  }
  if (!installedSessionChatApp(apps)) {
    void vscode.window.showInformationMessage(
      listed
        ? "Session Chat app is not installed on the daemon — opening the builtin transcript panel."
        : "Couldn't list installed apps — opening the builtin transcript panel.",
    )
    openBuiltin()
    return
  }
  const appId = installedSessionChatAppId(apps)
  await openChatUrl(chatUrl(getConfig().daemonUrl, session.id, appId), session.id, appId)
}

/**
 * `agentproto.openSessionInChatPanel` — ALWAYS the chat-panel webview panel,
 * bypassing the setting. Same fallback rule as openSessionInChat: when the
 * app isn't installed (or has no ui), say so once and open the builtin panel
 * instead — never a dead panel, never a browser tab.
 */
export async function openSessionInChatPanel(
  client: DaemonClient,
  session: Pick<SessionDescriptor, "id">,
  openBuiltin: () => void,
  openChatPanel: () => void,
): Promise<void> {
  let apps: Awaited<ReturnType<DaemonClient["listApps"]>> = []
  let listed = true
  try {
    apps = await client.listApps()
  } catch {
    apps = []
    listed = false
  }
  if (!installedSessionChatApp(apps)) {
    void vscode.window.showInformationMessage(
      listed
        ? "Session Chat app is not installed on the daemon — opening the builtin transcript panel."
        : "Couldn't list installed apps — opening the builtin transcript panel.",
    )
    openBuiltin()
    return
  }
  openChatPanel()
}