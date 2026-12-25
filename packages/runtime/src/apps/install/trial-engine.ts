import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { unpackApp } from "@agentproto/app"
import { createSessionsRegistry } from "../../sessions/sessions.js"
import { DAEMON_TOOL_NAMES } from "../../tools/daemon-tool-names.generated.js"
import { compareManifests, manifestDir } from "../data-relocate.js"
import { setAppDataPlan } from "../data-plan.js"
import { createAppRegistry, type InstalledApp } from "../registry.js"
import { registerAppTools } from "../tools.js"

/**
 * The install tools over a registry file the caller owns, with no daemon:
 * what `scripts/apps/provision-trial.mjs` plays its two passes on. Nothing
 * outside `persistPath`, `appsDir`, `workspacesConfigPath` and the folders the
 * records name is read from the user's own configuration or written to.
 */
export interface TrialEngine {
  provision(args: { dir: string }): Promise<Record<string, unknown>>
  installBundle(file: string): Promise<Record<string, unknown>>
  unpack(file: string, dest: string): Promise<string>
  record(appId: string): InstalledApp | undefined
  manifest(dir: string): Promise<unknown>
  compare(before: unknown, after: unknown): { added: string[]; removed: string[]; changed: string[] }
  close(): Promise<void>
}

export async function openTrialEngine(opts: { persistPath: string; appsDir: string; workspacesConfigPath: string; cacheDir: string }): Promise<TrialEngine> {
  // The data plan comes from this copy's records, never from the user's configuration.
  setAppDataPlan({})
  const appRegistry = createAppRegistry({ persistPath: opts.persistPath })
  const server = new McpServer({ name: "provision-trial", version: "0.0.0" })
  registerAppTools(server, {
    registry: createSessionsRegistry({ persist: false }),
    listRegisteredToolIds: async () => [...DAEMON_TOOL_NAMES],
    appRegistry,
    appsDir: opts.appsDir,
    workspacesConfigPath: opts.workspacesConfigPath,
    resolveAgentAdapter: async () => ({
      commandPreview: "provision trial",
      startSession: async () => {
        throw new Error("The provision trial starts no session.")
      },
    }),
    loadCatalogConfig: async () => ({ catalog: { defaultSource: false } }),
    catalogCacheDir: opts.cacheDir,
  } as Parameters<typeof registerAppTools>[1])
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: "provision-trial-client", version: "0.0.0" })
  await client.connect(clientSide)

  const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const result = (await client.callTool({ name, arguments: args })) as { content?: { type: string; text?: string }[]; isError?: boolean }
    const text = result.content?.find(c => c.type === "text")?.text ?? ""
    if (result.isError === true) throw new Error(text)
    return JSON.parse(text) as Record<string, unknown>
  }
  return {
    provision: args => call("app_provision", args),
    installBundle: file => call("app_install", { file }),
    unpack: async (file, dest) => (await unpackApp({ file, dest })).dir,
    record: appId => appRegistry.getApp(appId),
    manifest: async dir => (await manifestDir(dir)).manifest,
    compare: (before, after) => compareManifests(before as never, after as never),
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

export const trialPaths = (work: string): { persistPath: string; appsDir: string; workspacesConfigPath: string; cacheDir: string } => ({
  persistPath: join(work, "apps.json"),
  appsDir: join(work, "apps"),
  workspacesConfigPath: join(work, "workspaces.json"),
  cacheDir: join(work, "cache", "catalog"),
})
