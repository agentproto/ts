/**
 * Tool family docs. Pure data, exported as `@agentproto/runtime/tool-docs`.
 * Every daemon tool is documented in exactly one family.
 */
import { authProfileToolDoc } from "./auth-profile.js"
import { catalogToolDoc } from "./catalog.js"
import { harnessToolDoc } from "./harness.js"
import { modelListToolDoc } from "./model-list.js"
import { presetsToolDoc } from "./presets.js"
import { bundlesToolDoc } from "./bundles.js"
import { configToolDoc } from "./config.js"
import { toolModesToolDoc } from "./tool-modes.js"
import { toolJobsToolDoc } from "./tool-jobs.js"
import { permissionsToolDoc } from "./permissions.js"
import { providersToolDoc } from "./providers.js"
import { browserInstancesToolDoc } from "./browser-instances.js"
import { accountHealthToolDoc } from "./account-health.js"
import { accountSlotsToolDoc } from "./account-slots.js"
import { branchGcToolDoc } from "./branch-gc.js"
import { approvalsToolDoc } from "./approvals.js"
import { followupsToolDoc } from "./followups.js"
import { agentToolDoc } from "./agent.js"
import { appDataToolDoc, appToolDoc, appUiToolDoc } from "./app.js"
import { browserToolDoc } from "./browser.js"
import { renderToolDoc } from "./render.js"
import { daemonStatusToolDoc } from "./daemon-status.js"
import { fsToolDoc } from "./fs.js"
import { introspectionToolDoc } from "./introspection.js"
import { panelsToolDoc } from "./panels.js"
import { desktopToolDoc } from "./desktop.js"
import { devicesToolDoc } from "./devices.js"
import { joinTokensToolDoc } from "./join-tokens.js"
import { messagingToolDoc } from "./messaging.js"
import { memoryToolDoc } from "./memory.js"
import { pairingToolDoc } from "./pairing.js"
import { policiesToolDoc } from "./policies.js"
import { maintainToolDoc } from "./maintain.js"
import { prToolDoc } from "./pr.js"
import { quotaToolDoc } from "./quota.js"
import { modelCompleteToolDoc } from "./model-complete.js"
import { batchToolDoc } from "./batch.js"
import { reviewToolDoc } from "./review.js"
import { juryToolDoc } from "./jury.js"
import { peerConversationToolDoc } from "./peer-conversation.js"
import { tasksToolDoc } from "./tasks.js"
import { sentinelToolDoc } from "./sentinel.js"
import { commandsToolDoc } from "./commands.js"
import { cronToolDoc } from "./cron.js"
import { routinesToolDoc } from "./routines.js"
import { terminalsToolDoc } from "./terminals.js"
import { workflowsToolDoc } from "./workflows.js"
import { sessionLifecycleToolDoc } from "./session-lifecycle.js"
import { sessionArtifactsToolDoc } from "./session-artifacts.js"
import { sessionControlToolDoc } from "./session-control.js"
import { sessionFollowsToolDoc } from "./session-follows.js"
import { sessionObserveToolDoc } from "./session-observe.js"
import { mcpAppsToolDoc } from "./mcp-apps.js"
import { mcpImportToolDoc } from "./mcp-import.js"
import { skillImportToolDoc } from "./skill-import.js"
import { discoveryToolDoc } from "./discovery.js"
import { toolAuthoringToolDoc } from "./tool-authoring.js"
import { decisionToolDoc } from "./decision.js"
import { llmEndpointToolDoc } from "./llm-endpoint.js"
import { remoteToolDoc } from "./remote.js"
import { sandboxToolDoc } from "./sandbox.js"
import { tunnelsToolDoc } from "./tunnels.js"
import { sitesToolDoc } from "./sites.js"
import { channelsToolDoc } from "./channels.js"
import { reachToolDoc } from "./reach.js"
import { conversationToolDoc } from "./conversation.js"
import { workspaceBrainToolDoc } from "./workspace-brain.js"
import { sudoToolDoc } from "./sudo.js"
import type { ToolFamilyDoc } from "./types.js"
import { worktreeToolDoc } from "./worktree.js"

export { isDeprecatedDescription, missingKeys } from "./check-helpers.js"
export { defineToolFamilyDoc } from "./types.js"
export type {
  CliCommandDoc,
  ToolDoc,
  ToolEffect,
  ToolExample,
  ToolFamilyDoc,
  ToolHumanGate,
} from "./types.js"

export const TOOL_FAMILY_DOCS: readonly ToolFamilyDoc[] = [
  toolJobsToolDoc,
  workspaceBrainToolDoc,
  conversationToolDoc,
  reachToolDoc,
  channelsToolDoc,
  tunnelsToolDoc,
  sitesToolDoc,
  sandboxToolDoc,
  remoteToolDoc,
  llmEndpointToolDoc,
  decisionToolDoc,
  browserToolDoc,
  renderToolDoc,
  daemonStatusToolDoc,
  fsToolDoc,
  introspectionToolDoc,
  panelsToolDoc,
  authProfileToolDoc,
  catalogToolDoc,
  harnessToolDoc,
  modelListToolDoc,
  presetsToolDoc,
  bundlesToolDoc,
  configToolDoc,
  toolModesToolDoc,
  permissionsToolDoc,
  providersToolDoc,
  browserInstancesToolDoc,
  appToolDoc,
  appDataToolDoc,
  appUiToolDoc,
  mcpAppsToolDoc,
  mcpImportToolDoc,
  skillImportToolDoc,
  discoveryToolDoc,
  toolAuthoringToolDoc,
  accountHealthToolDoc,
  accountSlotsToolDoc,
  branchGcToolDoc,
  approvalsToolDoc,
  sudoToolDoc,
  followupsToolDoc,
  agentToolDoc,
  desktopToolDoc,
  devicesToolDoc,
  joinTokensToolDoc,
  messagingToolDoc,
  maintainToolDoc,
  memoryToolDoc,
  pairingToolDoc,
  policiesToolDoc,
  prToolDoc,
  quotaToolDoc,
  modelCompleteToolDoc,
  batchToolDoc,
  reviewToolDoc,
  juryToolDoc,
  peerConversationToolDoc,
  sessionArtifactsToolDoc,
  sessionControlToolDoc,
  sessionFollowsToolDoc,
  sessionObserveToolDoc,
  sessionLifecycleToolDoc,
  sentinelToolDoc,
  tasksToolDoc,
  worktreeToolDoc,
  workflowsToolDoc,
  cronToolDoc,
  routinesToolDoc,
  commandsToolDoc,
  terminalsToolDoc,
]
