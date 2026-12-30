/**
 * The `ui` block `performInstall` persists on an `InstalledApp`, built from the
 * app's normalized `AppUiDefinition`. Only the fields listed here are carried,
 * so a new `ui` field reaches the installed record (and survives a resync)
 * by being added below.
 */

import type { AppUiDefinition } from "@agentproto/app"
import type { InstalledApp } from "../registry.js"

export function installedUiRecord(
  path: string,
  ui: AppUiDefinition | undefined,
  allowUiBuild: boolean,
): NonNullable<InstalledApp["ui"]> {
  return {
    path,
    ...(ui?.title !== undefined ? { title: ui.title } : {}),
    ...(ui?.description !== undefined ? { description: ui.description } : {}),
    ...(ui?.tools !== undefined ? { tools: ui.tools } : {}),
    ...(ui?.pageTools !== undefined ? { pageTools: ui.pageTools } : {}),
    ...(ui?.linkRoute !== undefined ? { linkRoute: ui.linkRoute } : {}),
    ...(ui?.toolScope !== undefined ? { toolScope: ui.toolScope } : {}),
    ...(ui?.hidden !== undefined ? { hidden: ui.hidden } : {}),
    ...(ui?.crossApp !== undefined ? { crossApp: ui.crossApp } : {}),
    ...(ui?.remote !== undefined ? { remote: ui.remote } : {}),
    ...(ui?.csp !== undefined ? { csp: ui.csp } : {}),
    ...(ui?.install !== undefined ? { install: ui.install } : {}),
    ...(ui?.build !== undefined && allowUiBuild ? { build: ui.build } : {}),
    // OpenAI MCP-extensions carrier: the normalized, app-validated
    // `ui.extensions` block persists verbatim on the installed record;
    // `makeInstalledAppUiApps` is the only consumer. Apps without the block
    // install identically to before.
    ...(ui?.extensions !== undefined ? { extensions: ui.extensions } : {}),
  }
}
