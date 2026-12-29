/**
 * MCP tools that expose the sessions registry to agents connected to
 * the daemon. This module is a FACADE: the agent-family tools live in
 * `agent-tools.ts`, and the session-family tools in one registrar per
 * family under `session-tools/`, registered here in a fixed order.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { registerAgentTools } from "./agent-tools.js"
import { registerLineageTools } from "./orchestration/lineage-tools.js"
import { buildSessionToolsContext } from "./session-tools/context.js"
import { registerListingTools } from "./session-tools/listing.js"
import { registerSessionStateTools } from "./session-tools/session-state.js"
import { registerTranscriptsTools } from "./session-tools/transcripts.js"
import { registerContinuationTools } from "./session-tools/continuation.js"
import { registerInventoryTools } from "./session-tools/inventory.js"
import { registerMcpSkillsTools } from "./session-tools/mcp-skills.js"
import { registerMcpLoginTools } from "./mcp/login-tools.js"
import { registerCapabilityTools } from "./session-tools/capabilities.js"
import { registerTreeQueueTools } from "./session-tools/tree-queue.js"
import { registerWorktreeGcTools } from "./session-tools/worktree-gc.js"
import { registerTerminalRestartTools } from "./session-tools/terminal-restart.js"
import { registerStewardTools } from "./session-tools/steward.js"
import { registerLabelsPinningTools } from "./session-tools/labels-pinning.js"
import { registerTerminalsTools } from "./session-tools/terminals.js"
import type { RegisterSessionToolsOptions } from "./session-tools/options.js"

export type { RegisterSessionToolsOptions } from "./session-tools/options.js"
export {
  callTimeoutMsSchema,
  UNKNOWN_ORIGIN,
  groupRootsByOrigin,
  NOISE_GROUP_MIN,
  noiseGroupLabel,
  groupNoiseRoots,
  buildSessionTree,
  compactSessionItem,
  sessionCommandItem,
  compactSessionCommandItem,
  compactDiscoveredMcp,
  compactImportedMcpEntry,
  compactImportedSkillEntry,
  compactProxyTool,
  compactQueuedPromptView,
  compactWorktreeStatus,
  compactSessionItemWithProvenance,
} from "./session-tools/helpers.js"
export type {
  SessionTreeNode,
  ReviewBadge,
  OriginGroup,
  SessionListCompactItem,
  SessionCommandItem,
  DiscoveredMcpCompactItem,
  ImportedMcpCompactEntry,
  ImportedSkillCompactEntry,
  ProxyToolCompactItem,
  QueuedPromptCompactItem,
  WorktreeStatusCompactItem,
  SessionListCompactItemWithProvenance,
} from "./session-tools/helpers.js"

export function registerSessionTools(
  rawServer: McpServer,
  opts: RegisterSessionToolsOptions
): void {
  const ctx = buildSessionToolsContext(rawServer, opts)
  const { server } = ctx

  // Delegate the agent-family tools to the dedicated module.
  registerAgentTools(server, opts)

  // The lineage-handover verbs (`session_adopt`): the explicit succession
  // surface. Root-only in practice: a scoped orchestrator's tool subset
  // does not name `session_adopt`, so a child session can never adopt
  // its siblings.
  registerLineageTools(server, {
    registry: opts.registry,
    ...(opts.callerScope ? { callerScope: opts.callerScope } : {}),
    ...(opts.callerSessionId ? { callerSessionId: opts.callerSessionId } : {}),
  })

  registerListingTools(ctx)
  registerSessionStateTools(ctx)
  registerTranscriptsTools(ctx)
  registerContinuationTools(ctx)
  registerInventoryTools(ctx)
  registerMcpSkillsTools(ctx)
  registerMcpLoginTools(ctx.server, { proxy: ctx.mcpProxy })
  registerCapabilityTools(ctx)
  registerTreeQueueTools(ctx)
  registerWorktreeGcTools(ctx)
  registerTerminalRestartTools(ctx)
  registerStewardTools(ctx)
  registerLabelsPinningTools(ctx)
  registerTerminalsTools(ctx)
}



/** Re-exported from agent-tools.ts for backwards compatibility. */
export { stripAnsi } from "./agent-tools.js"

/**
 * Re-exported from agent-tools.ts for backwards compatibility.
 * The canonical definition lives there; callers importing from this
 * module still compile.
 */
export { registerExportSessionTool, collectSubtree } from "./agent-tools.js"
export type { ExportSessionOps } from "./agent-tools.js"

/**
 * Re-exported from conversation-read.ts so callers of session-tools.ts
 * (e.g. index.ts, which registers `agent_export` from this module too)
 * have one import site for both. The canonical definition lives there.
 */
export { registerConversationReadTool, readConversation } from "./conversations/conversation-read.js"
export type { ConversationReadOps, ConversationReadInput, ConversationReadResult } from "./conversations/conversation-read.js"
/**
 * Re-exported from conversation-locate-tool.ts so index.ts has one import
 * site with the other conversation tools. Canonical definition lives there.
 */
export {
  registerConversationLocateTool,
  locateConversation,
} from "./conversations/conversation-locate-tool.js"
export type {
  ConversationLocateInput,
  ConversationLocateResult,
} from "./conversations/conversation-locate-tool.js"

/**
 * Re-exported from conversation-export.ts so callers of session-tools.ts
 * (e.g. index.ts) have one import site for the cross-adapter conversation
 * writer next to the reader above. The canonical definition lives there.
 */
export {
  registerConversationExportTool,
  exportConversation,
  writeToNativeStore,
} from "./conversations/conversation-export.js"
export type {
  ConversationExportOps,
  ConversationExportInput,
  ConversationExportResult,
  ConversationExportTarget,
} from "./conversations/conversation-export.js"