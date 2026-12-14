import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { createCheckpointSources } from "../lifecycle/checkpoint-extract.js"
import type { SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { withToolSubset } from "../tools/tool-subset.js"
import { catchErrors, paginated } from "@agentproto/tool"
import { registerBuiltinTool } from "@agentproto/mcp-server"
import { worktreeGcJobs } from "../git/gc-jobs.js"
import type { RegisterSessionToolsOptions } from "./options.js"
import { branchGcJobs, sandboxCheckpointGcJobs, sessionGcJobs, sessionWrapupApplyJobs, sessionWrapupJobs } from "./helpers.js"

export interface SessionToolsContext {
  server: McpServer
  opts: RegisterSessionToolsOptions
  registry: RegisterSessionToolsOptions["registry"]
  workspace: RegisterSessionToolsOptions["workspace"]
  mcpProxy: RegisterSessionToolsOptions["mcpProxy"]
  callerScope: RegisterSessionToolsOptions["callerScope"]
  callerSessionId: RegisterSessionToolsOptions["callerSessionId"]
  resolveAgentAdapter: RegisterSessionToolsOptions["resolveAgentAdapter"]
  listWorktreeStatuses: RegisterSessionToolsOptions["listWorktreeStatuses"]
  runWorktreeGc: RegisterSessionToolsOptions["runWorktreeGc"]
  runBranchGc: RegisterSessionToolsOptions["runBranchGc"]
  runSandboxCheckpointGcSweep: RegisterSessionToolsOptions["runSandboxCheckpointGcSweep"]
  recordBranchGcVerdict: RegisterSessionToolsOptions["recordBranchGcVerdict"]
  readBranchGcVerdict: RegisterSessionToolsOptions["readBranchGcVerdict"]
  restoreBranchGc: RegisterSessionToolsOptions["restoreBranchGc"]
  listCatalogModels: RegisterSessionToolsOptions["listCatalogModels"]
  loadDefaultsConfig: RegisterSessionToolsOptions["loadDefaultsConfig"]
  reviewRunner: RegisterSessionToolsOptions["reviewRunner"]
  listAgentAdapters: RegisterSessionToolsOptions["listAgentAdapters"]
  buildSpawnDeps: (resolve: NonNullable<RegisterSessionToolsOptions["resolveAgentAdapter"]>) => SpawnAgentSessionDeps
  checkpointSources: ReturnType<typeof createCheckpointSources>
  ptyEnabled: boolean
  registerPaginatedListTool: <TInput, TItem extends object>(args: {
    id: string
    description: string
    schema: z.ZodType<TInput>
    body: (input: TInput) => Promise<TItem[]>
    project: (item: TItem) => object
    keyOf: (item: TItem) => string | number | null
    itemKey: string
    defaultLimit?: number
    includeTotal?: boolean
  }) => void
}

export function buildSessionToolsContext(
  rawServer: McpServer,
  opts: RegisterSessionToolsOptions,
): SessionToolsContext {
  // When a subset is requested, every `server.tool(...)` below is
  // filtered through this one guard (ADR §4.2). No subset → raw server.
  const server = opts.toolSubset
    ? withToolSubset(rawServer, opts.toolSubset)
    : rawServer
  const {
    registry,
    workspace,
    mcpProxy,
    callerScope,
    callerSessionId,
    resolveAgentAdapter,
    listWorktreeStatuses,
    runWorktreeGc,
    runBranchGc,
    runSandboxCheckpointGcSweep,
    recordBranchGcVerdict,
    readBranchGcVerdict,
    restoreBranchGc,
    listCatalogModels,
    loadDefaultsConfig,
    reviewRunner,
    listAgentAdapters,
  } = opts
  /** The spawn dependencies shared by the continuation-style tools
   *  (`session_continue_fresh`, `session_handoff`, `session_migrate`). */
  const buildSpawnDeps = (
    resolve: NonNullable<typeof resolveAgentAdapter>,
  ): SpawnAgentSessionDeps => ({
    registry,
    resolveAgentAdapter: resolve,
    ...(opts.daemonMcpUrl ? { daemonMcpUrl: opts.daemonMcpUrl } : {}),
    ...(opts.buildOrchestratorMcp ? { buildOrchestratorMcp: opts.buildOrchestratorMcp } : {}),
    ...(opts.webhookNotifier ? { webhookNotifier: opts.webhookNotifier } : {}),
    ...(opts.resolveSandboxProvider ? { resolveSandboxProvider: opts.resolveSandboxProvider } : {}),
    ...(opts.provisionWorktree ? { provisionWorktree: opts.provisionWorktree } : {}),
    ...(opts.resolveWorktreeIsolation ? { resolveWorktreeIsolation: opts.resolveWorktreeIsolation } : {}),
    ...(opts.loadRoleRegistry ? { loadRoleRegistry: opts.loadRoleRegistry } : {}),
    ...(listCatalogModels ? { listCatalogModels } : {}),
    ...(opts.ensureLlmEndpointRunning ? { ensureLlmEndpointRunning: opts.ensureLlmEndpointRunning } : {}),
  })

  const checkpointSources = createCheckpointSources({
    ...(opts.supervisor ? { supervisor: opts.supervisor } : {}),
    ...(opts.taskLedger ? { taskLedger: opts.taskLedger } : {}),
  })
  const ptyEnabled = opts.ptyEnabled === true
  // Point the module-level branch_gc job registry at the injected dir (tests
  // use this to avoid writing into the real home directory). Last write wins.
  if (opts.branchGcJobsDir) branchGcJobs.setDir(opts.branchGcJobsDir)
  if (opts.sandboxCheckpointGcJobsDir) sandboxCheckpointGcJobs.setDir(opts.sandboxCheckpointGcJobsDir)
  if (opts.worktreeGcJobsDir) worktreeGcJobs.setDir(opts.worktreeGcJobsDir)
  if (opts.sessionWrapupJobsDir) sessionWrapupJobs.setDir(opts.sessionWrapupJobsDir)
  if (opts.sessionGcJobsDir) sessionGcJobs.setDir(opts.sessionGcJobsDir)
  if (opts.sessionWrapupApplyJobsDir) sessionWrapupApplyJobs.setDir(opts.sessionWrapupApplyJobsDir)

  // Shared registration helper for the list tools migrated onto the AIP
  // contract layer (session_list's pattern): defineTool + implementTool +
  // a single-candidate builtin driver + toMcpTool with catchErrors() and
  // paginated() transformers. `body` returns the FULL, unprojected rows —
  // the compact projection is `project`'s job; errors thrown anywhere in
  // the body surface as the canonical MCP error result.
  const registerPaginatedListTool = <TInput, TItem extends object>(args: {
    id: string
    description: string
    schema: z.ZodType<TInput>
    body: (input: TInput) => Promise<TItem[]>
    project: (item: TItem) => object
    keyOf: (item: TItem) => string | number | null
    itemKey: string
    /** Row cap for a call with no `limit`/`cursor` (default: unbounded). */
    defaultLimit?: number
    /** Add `total` to the no-`limit`/`cursor` wrapper too (default off). */
    includeTotal?: boolean
  }): void => {
    registerBuiltinTool<TInput, TItem[]>(server, {
      id: args.id,
      description: args.description,
      inputSchema: args.schema,
      handler: (input) => args.body(input),
      transformers: [
        catchErrors(),
        paginated({
          project: args.project,
          keyOf: args.keyOf,
          maxLimit: 200,
          itemKey: args.itemKey,
          ...(args.defaultLimit !== undefined ? { defaultLimit: args.defaultLimit } : {}),
          ...(args.includeTotal ? { includeTotal: true } : {}),
        }),
      ],
    })
  }

  return {
    server,
    opts,
    registry,
    workspace,
    mcpProxy,
    callerScope,
    callerSessionId,
    resolveAgentAdapter,
    listWorktreeStatuses,
    runWorktreeGc,
    runBranchGc,
    runSandboxCheckpointGcSweep,
    recordBranchGcVerdict,
    readBranchGcVerdict,
    restoreBranchGc,
    listCatalogModels,
    loadDefaultsConfig,
    reviewRunner,
    listAgentAdapters,
    buildSpawnDeps,
    checkpointSources,
    ptyEnabled,
    registerPaginatedListTool,
  }
}
