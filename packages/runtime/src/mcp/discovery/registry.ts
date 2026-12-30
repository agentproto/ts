/** The ordered registry of MCP discovery sources and helpers over it. */

import type { McpPlatform, McpSourceContext, McpSourceDefinition } from "./contract.js"
import { antigravitySource } from "./antigravity.js"
import { claudeCodeSource } from "./claude-code.js"
import { claudeDesktopSource } from "./claude-desktop.js"
import { codexSource } from "./codex.js"
import { copilotSource } from "./copilot.js"
import { cursorSource } from "./cursor.js"
import { geminiCliSource } from "./gemini-cli.js"
import { gooseSource } from "./goose.js"
import { openCodeSource } from "./opencode.js"
import { vscodeSource } from "./vscode.js"
import { windsurfSource } from "./windsurf.js"
import { zedSource } from "./zed.js"

export const MCP_SOURCES: readonly McpSourceDefinition[] = [
  antigravitySource,
  claudeCodeSource,
  claudeDesktopSource,
  codexSource,
  copilotSource,
  cursorSource,
  geminiCliSource,
  gooseSource,
  openCodeSource,
  vscodeSource,
  windsurfSource,
  zedSource,
]

export const MCP_SOURCE_IDS: readonly string[] = MCP_SOURCES.map(source => source.id)

export function getMcpSource(id: string): McpSourceDefinition | undefined {
  return MCP_SOURCES.find(source => source.id === id)
}

export function isMcpSourceId(id: string): boolean {
  return MCP_SOURCES.some(source => source.id === id)
}

export function isEditorSource(id: string): boolean {
  return getMcpSource(id)?.family === "editor"
}

/** Every config file path a source reads on the given OS/context. */
export function mcpSourcePaths(sourceId: string, ctx: McpSourceContext): string[] {
  const source = getMcpSource(sourceId)
  if (!source) return []
  return source.locations[ctx.platform as McpPlatform].map(location => location.path(ctx))
}
