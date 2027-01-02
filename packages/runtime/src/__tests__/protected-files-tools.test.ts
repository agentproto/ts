/**
 * Every daemon tool that takes a path is listed here: either it refuses the
 * protected files (`access/protected-files.ts`), shown below or in its own
 * suite, or it says why it needs not to. A new tool with a path argument, or a
 * new path argument on a tool, fails this file until it is in one of the lists.
 */

import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { execFileSync } from "node:child_process"
import { driverSpec } from "@agentproto/driver"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMcpServer } from "../access/guarded-mcp-server.js"
import { protectedPathSpellings, secretRefusal } from "../access/protected-files.js"
import { agentprotoHome, agentprotoPath } from "../agentproto-home.js"
import { resetAppDataPlan, setAppDataPlan } from "../apps/data-plan.js"
import { purgeAppData, relocateAppData, rollbackAppData } from "../apps/data-relocate.js"
import { registerAppDataTools } from "../apps/data.js"
import { registerAppExternalTools } from "../apps/external.js"
import { earlyInstallRefusal } from "../apps/isolated/reach.js"
import { createAppRegistry } from "../apps/registry.js"
import { downloadTo, stageAgentApp } from "../apps/remote-install.js"
import { registerInstallPlanTools } from "../apps/install/plan-tools.js"
import { loadAgentManifestDefaults } from "../spawn/agent-manifest.js"
import { registerWorkflowTools } from "../workflows/orchestration-tools.js"
import { resolveInstallDataDir } from "../apps/tools.js"
import { BatchService } from "../batch/service.js"
import { registerFsTools } from "../fs-tools.js"
import { registerPageRenderTools } from "../render/page-render.js"
import { sendOutbound } from "../messaging/outbound-adapters.js"
import { HOST_CALLER } from "../permissions/caller-scope.js"
import { stageCollectEvidence, stageSelectReview } from "../review/decision-workflow-tools.js"
import { createReviewPackLoader } from "../review/pack-loader.js"
import { createReviewLedger } from "../review/ledger.js"
import { createReviewLaneExecutor, createReviewRunner } from "../review/runner.js"
import { addSessionArtifact, setDefaultArtifactAllowedDirs } from "../sessions/artifacts.js"
import { importSkill } from "../skill-imports.js"
import { bootToolSurface } from "../tools/tool-surface.js"

/** Refused by the tool. The note says where the refusal is shown. */
const GUARDED: Record<string, string> = {
  "file_write:path": "here",
  "file_delete:path": "here",
  "directory_create:path": "here",
  "app_data_write:path": "here",
  "app_data_purge:path": "here",
  "app_data_relocate:to": "here",
  "app_install:dataDir": "here (resolveInstallDataDir)",
  "app_apply:dataDir": "here (resolveInstallDataDir)",
  "page_render:out": "here (page-render)",
  "review_export:outPath": "review/__tests__/review-runner.test.ts",
  "workflow_publish:to": "run-workspace.test.ts",
  "voice_speak:outputPath": "here",
  "create_driver:dir": "here",
  "update_driver:path": "here",
  "delete_driver:path": "here",
}

/** Opens or copies what is at the path, and refuses a secret. The note says where that is shown. */
const READ_GUARDED: Record<string, string> = {
  "file_read:path": "here",
  "voice_transcribe:filePath": "here",
  "file_info:path": "here",
  "app_data_read:path": "here",
  "app_external_read:path": "here",
  "app_external_read:root": "here",
  "session_artifact_add:sourcePath": "here",
  "skill_import:path": "here",
  "transmit_message:attachments[].path": "here (sendOutbound)",
  "batch_submit:requestsFile": "here",
  "decision_collect_evidence:policyPath": "here (stageCollectEvidence)",
  "app_install:file": "here (stageAgentApp)",
  "app_install:dir": "here (earlyInstallRefusal)",
  "app_apply:dir": "here (earlyInstallRefusal)",
  "app_provision:dir": "here (earlyInstallRefusal)",
  "app_install_plan:dir": "here (secretRefusal)",
  "load_driver:path": "here",
  "list_driver:dir": "here",
  "resolve_driver:baseDir": "here",
  "resolve_driver:block.file": "here",
  "workflow_run_file:path": "here",
  "agent_start:agentPath": "here (loadAgentManifestDefaults)",
  "app_install:licenseFile": "apps/entitled/__tests__/install-tools.test.ts",
  "branch_gc_restore:logPath": "branch-gc-surface.test.ts",
  "decision_run_review:manifestPath": "not shown: the same manifest loader as review_run, behind the earlier decision stages",
  "decision_select_review:manifestPath": "not shown: the same manifest loader as review_run, behind the earlier decision stages",
  "review_run:manifestPath": "review/__tests__/review-runner.test.ts",
  "setup_tunnel_provider:connectorTokenFile": "here (cloudflare-token readConnectorTokenFile)",
}

const EXEMPT: ReadonlyArray<readonly [reason: string, args: string]> = [
  ["answers with names and sizes only, never with what a file holds", "app_data_list:dir app_external_list:path app_external_list:root directory_list:path"],
  [
    "compared as text with recorded paths, or a name inside a folder already judged: nothing is opened at it",
    "app_install:subdir app_tunnel:dir conversation_locate:target skill_get:path",
  ],
  ["a directory git is run in", "review_export:cwd"],
  [
    "where a program runs or which repository is meant: what a program with a terminal writes is the documented limit",
    "agent_export:cwd agent_start:cwd agentproto_reviews:cwd app_run:cwd command_execute:cwd command_log_tail:cwd " +
      "conversation_export:cwd cron_create:action.agentPath cron_create:action.cwd cron_update:action.agentPath cron_update:action.cwd " +
      "decision_collect_evidence:cwd decision_run_review:cwd decision_select_review:cwd desktop_conversation_create:cwd " +
      "inbound_watcher_start:cwd llm_endpoint_start:binPath review_ledger:cwd review_pr:cwd review_run:cwd review_run:pr.repo " +
      "session_list:cwd terminal_start:cwd user_preset_save:config.cwd user_preset_save:cwd workflow_run_file:cwd " +
      "workflow_start:cwd branch_gc:repoRoot branch_gc_restore:repoRoot branch_gc_verdict:repoRoot branch_gc_verdict_get:repoRoot " +
      "branch_gc_review_worktree:repoRoot model_roles:repoRoot sandbox_checkpoint_gc:repoRoot worktree_gc:repoRoot worktree_status:repoRoot",
  ],
  ["a path inside the sandbox, not on this disk", "sandbox_exec:cwd sandbox_exec:files sandbox_exec:files[].path"],
  [
    "only worktrees under the daemon's own review root, or ones git itself lists; worktree_gc keeps one that holds a protected file (worktree-gc-surface.test.ts)",
    "branch_gc_review_worktree:path branch_gc_review_worktree:paths worktree_gc:leftovers worktree_gc:leftovers[].path " +
      "worktree_gc:noisePaths worktree_gc:reviewedPaths",
  ],
  ["a location another program reads or writes its own files in (codex, cloudflared)", "auth_profile_create:codexHome auth_profile_import:codexHome auth_profile_update:codexHome setup_tunnel_provider:credentialsFile tunnel_create:credentialsFile"],
  [
    "not a path on this disk: an id, a name, a domain or a URL path",
    "app_link_mint:path approval_request:target approval_routing_explain:target conversation_export:target device_prompt:target " +
      "device_rename:target device_revoke:target device_sessions:target join_token_revoke:target message_send:to pair_confirm:target " +
      "pair_decline:target pair_revoke:target permissions_explain:target sandbox_list:to session_adopt:to sudo_request:target " +
      "sudo_status:target tool_modes_get:target tool_modes_set:target tunnel_create:root workspace_brain_ingest:workspace " +
      "workspace_brain_query:workspace workspace_brain_status:workspace",
  ],
]

/** An argument is taken for a path by its name. */
const PATH_NAME = /^(cwd|dir|path|paths|file|files|root|to|dest|destination|out|output|into|target|subdir|repo|workspace|leftovers|reviewedPaths)$|(Dir|Path|Paths|File|Root|Home)$/

interface Schema {
  properties?: Record<string, Schema>
  items?: Schema
  anyOf?: Schema[]
  oneOf?: Schema[]
  allOf?: Schema[]
  additionalProperties?: Schema | boolean
}

function pathArguments(tool: string, schema: Schema | undefined, prefix = ""): string[] {
  if (!schema) return []
  return [
    ...Object.entries(schema.properties ?? {}).flatMap(([name, sub]) => [
      ...(PATH_NAME.test(name) ? [`${tool}:${prefix}${name}`] : []),
      ...pathArguments(tool, sub, `${prefix}${name}.`),
      ...pathArguments(tool, sub.items, `${prefix}${name}[].`),
    ]),
    ...[...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])].flatMap(sub => pathArguments(tool, sub, prefix)),
    ...(typeof schema.additionalProperties === "object" ? pathArguments(tool, schema.additionalProperties, `${prefix}*.`) : []),
  ]
}

async function connect(server: McpServer): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: "protected-files-test", version: "0.0.0" })
  await client.connect(clientSide)
  return client
}

describe("the daemon's tools that take a path", () => {
  it("are all listed, guarded or exempt", async () => {
    // The booted surface, plus the doctype verbs a host adds with its specs (the CLI serves the driver one).
    const surface = await bootToolSurface()
    const { server } = await createMcpServer({ specs: [driverSpec], workspace: mkdtempSync(join(tmpdir(), "protected-verbs-")) })
    const verbs = (await (await connect(server)).listTools()).tools
    const found = new Set([
      ...surface.tools.flatMap(t => pathArguments(t.name, t.inputSchema as Schema)),
      ...verbs.flatMap(t => pathArguments(t.name, t.inputSchema as Schema)),
    ])
    await surface.close()
    const exempt = EXEMPT.flatMap(([, args]) => args.split(" "))
    const guarded = { ...GUARDED, ...READ_GUARDED }
    const listed = new Set([...Object.keys(guarded), ...exempt])
    expect([...found].filter(a => !listed.has(a)).sort(), "path arguments that are neither guarded nor exempt").toEqual([])
    expect([...listed].filter(a => !found.has(a)).sort(), "listed arguments that no tool takes any more").toEqual([])
    expect(exempt.filter(a => a in guarded)).toEqual([])
    expect(Object.keys(GUARDED).filter(a => a in READ_GUARDED)).toEqual([])
  }, 60_000)
})

const REFUSAL = /no tool writes there/
const CONFIG = '{"kept":true}'

describe("each guarded tool refuses", () => {
  let previousHome: string | undefined
  let root: string
  let registry: string

  beforeEach(() => {
    previousHome = process.env.AGENTPROTO_HOME
    root = mkdtempSync(join(tmpdir(), "protected-tools-"))
    // The workspace holds the agentproto home, the case the file tools can reach it in.
    process.env.AGENTPROTO_HOME = join(root, "old.migrated-2026-01-01", "home")
    registry = agentprotoPath("access", "registry.json")
    mkdirSync(agentprotoPath("access"), { recursive: true })
    writeFileSync(registry, "{}")
    writeFileSync(agentprotoPath("config.json"), CONFIG)
  })

  afterEach(() => {
    if (previousHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = previousHome
    rmSync(root, { recursive: true, force: true })
  })

  const intact = (): void => {
    expect(readFileSync(registry, "utf8")).toBe("{}")
    expect(readFileSync(agentprotoPath("config.json"), "utf8")).toBe(CONFIG)
  }

  async function refuses(client: Client, name: string, args: Record<string, unknown>): Promise<void> {
    const result = await client.callTool({ name, arguments: args })
    expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true)
    expect(JSON.stringify(result.content)).toMatch(REFUSAL)
    intact()
  }

  it("file_write, file_delete and directory_create", async () => {
    const server = new McpServer({ name: "fs", version: "0.0.0" })
    registerFsTools(server, { workspace: root, callerScope: HOST_CALLER })
    const client = await connect(server)
    for (const path of [registry, agentprotoPath("config.json"), agentprotoPath("config.json.lock")]) {
      await refuses(client, "file_write", { path, content: "x" })
      await refuses(client, "file_delete", { path })
    }
    await refuses(client, "directory_create", { path: agentprotoPath("access", "more") })
    await refuses(client, "file_delete", { path: agentprotoHome() })
    await refuses(client, "file_delete", { path: "old.migrated-2026-01-01" })
    const beside = await client.callTool({ name: "file_write", arguments: { path: "notes.txt", content: "x" } })
    expect(beside.isError).toBeFalsy()
  })

  it("app_data_write, even for an app recorded with the agentproto home as its data dir", async () => {
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({ appId: "@x/a", dir: join(root, "code"), dataDir: agentprotoHome(), agents: [], workflows: [], unvalidatedAgentTools: [] })
    const server = new McpServer({ name: "data", version: "0.0.0" })
    registerAppDataTools(server, { appRegistry, callerScope: HOST_CALLER } as never)
    const client = await connect(server)
    for (const path of ["config.json", "access/registry.json", "access/new/file.json"]) {
      await refuses(client, "app_data_write", { appId: "@x/a", path, content: { a: 1 } })
    }
    expect(existsSync(agentprotoPath("access", "new"))).toBe(false)
    // app_data_migrate takes no path, but names files after ids found in the data.
    writeFileSync(agentprotoPath("ranked-jobs.json"), JSON.stringify([{ jobId: "../config" }]))
    await client.callTool({ name: "app_data_migrate", arguments: { appId: "@x/a" } }).catch(() => undefined)
    intact()
  })

  it("page_render, whose output name is the caller's", async () => {
    const server = new McpServer({ name: "render", version: "0.0.0" })
    registerPageRenderTools(server, {
      workspace: root,
      sessions: { get: () => ({ cwd: agentprotoHome() }) },
      callerSessionId: "sess_test",
      engine: async () => {
        throw new Error("the engine must not run")
      },
      log: () => undefined,
      networkDenied: () => false,
    })
    const client = await connect(server)
    await refuses(client, "page_render", { source: "page.html", format: "png", out: "config.json" })
    await refuses(client, "page_render", { source: "page.html", format: "png", out: "sessions.json", overwrite: true })
  })

  it("app_data_write over a link the way to them goes through", async () => {
    const dataDir = join(root, "data")
    mkdirSync(join(dataDir, "real", "access"), { recursive: true })
    symlinkSync(join(dataDir, "real"), join(dataDir, "state"))
    process.env.AGENTPROTO_HOME = join(dataDir, "state")
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({ appId: "@x/a", dir: join(root, "code"), dataDir, agents: [], workflows: [], unvalidatedAgentTools: [] })
    const server = new McpServer({ name: "data", version: "0.0.0" })
    registerAppDataTools(server, { appRegistry, callerScope: HOST_CALLER } as never)
    const client = await connect(server)
    const result = await client.callTool({ name: "app_data_write", arguments: { appId: "@x/a", path: "state", content: "x" } })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toMatch(REFUSAL)
    expect(lstatSync(join(dataDir, "state")).isSymbolicLink()).toBe(true)
  })

  it("app_data_purge of a retired dir that holds them", async () => {
    const appRegistry = createAppRegistry({ persistPath: join(root, "apps.json") })
    const result = purgeAppData({ appRegistry }, { path: join(root, "old.migrated-2026-01-01"), confirm: true })
    expect(await result).toEqual({ ok: false, error: expect.stringMatching(REFUSAL) })
    intact()
  })

  it("a data dir at, under or around them: app_install, app_apply and app_data_relocate", async () => {
    mkdirSync(join(root, "code"))
    for (const explicit of [agentprotoHome(), agentprotoPath("access"), root]) {
      expect(await resolveInstallDataDir({ appId: "@x/a", dir: join(root, "code"), explicit })).toMatchObject({
        ok: false,
        error: expect.stringMatching(REFUSAL),
      })
    }
    const appRegistry = createAppRegistry({ persistPath: join(root, "apps.json") })
    mkdirSync(join(root, "data"))
    appRegistry.upsertApp({ appId: "@x/a", dir: join(root, "code"), dataDir: join(root, "data"), agents: [], workflows: [], unvalidatedAgentTools: [] })
    const moved = await relocateAppData({ appRegistry }, { appId: "@x/a", to: agentprotoHome() })
    expect(moved).toMatchObject({ ok: false, error: expect.stringMatching(REFUSAL) })
    intact()
  })

  /** An installed app, recorded wherever a test says its folders are. */
  const installed = (dirs: { dataDir: string; stateDir?: string; previousDataDir?: string }) => {
    const appRegistry = createAppRegistry({ persistPath: join(root, "apps.json") })
    appRegistry.upsertApp({ appId: "@x/a", dir: join(root, "code"), agents: [], workflows: [], unvalidatedAgentTools: [], ...dirs })
    return appRegistry
  }

  it.each<[string, () => { dataDir: string; stateDir?: string }, string?]>([
    ["its data dir holds them", () => ({ dataDir: agentprotoHome() })],
    ["its state dir holds them", () => ({ dataDir: join(root, "data"), stateDir: agentprotoHome() })],
    ["its state would go among them", () => ({ dataDir: join(root, "data"), stateDir: join(root, "state") }), "access"],
  ])("app_data_relocate of an app when %s: nothing is copied or renamed", async (_name, dirs, stateRoot) => {
    mkdirSync(join(root, "data"))
    mkdirSync(join(root, "state"))
    if (stateRoot !== undefined) setAppDataPlan({ stateRoot: agentprotoPath(stateRoot) })
    try {
      const moved = await relocateAppData({ appRegistry: installed(dirs()) }, { appId: "@x/a", to: join(root, "target") })
      expect(moved).toMatchObject({ ok: false, error: expect.stringMatching(REFUSAL) })
    } finally {
      resetAppDataPlan()
    }
    expect(existsSync(join(root, "target"))).toBe(false)
    intact()
  })

  it.each(["fromDataDir", "toDataDir", "retiredDataDir", "fromStateDir", "toStateDir", "retiredStateDir"])(
    "a rollback whose %s holds them moves nothing",
    async field => {
      const entry = {
        appId: "@x/a",
        fromDataDir: join(root, "from"),
        toDataDir: join(root, "to"),
        retiredDataDir: join(root, "retired"),
        targetManifest: { entries: [], fileCount: 0, totalBytes: 0 },
        switchedAt: new Date().toISOString(),
        [field]: agentprotoHome(),
      }
      const appRegistry = installed({ dataDir: entry.toDataDir, previousDataDir: entry.fromDataDir })
      writeFileSync(join(root, "app-data-relocations.json"), JSON.stringify({ version: 1, relocations: { "@x/a": entry } }))
      const rolled = await rollbackAppData({ appRegistry }, { appId: "@x/a", discardNew: true })
      expect(rolled).toMatchObject({ ok: false, error: expect.stringMatching(REFUSAL) })
      intact()
    },
  )

  it("the doctype verbs: create, update and delete", async () => {
    const { server } = await createMcpServer({ specs: [driverSpec], workspace: root })
    const client = await connect(server)
    const params = { id: "echo-x", name: "X", description: "Test driver", kind: "http", implements: [{ tool: "echo", version: "1.0.0" }] }
    await refuses(client, "create_driver", { params, dir: agentprotoPath("access") })
    expect(existsSync(agentprotoPath("access", "echo-x"))).toBe(false)
    await refuses(client, "update_driver", { path: agentprotoPath("config.json"), patch: {} })
    for (const path of [registry, agentprotoPath("config.json"), agentprotoHome()]) await refuses(client, "delete_driver", { path })
  })

  it("voice_speak refuses a protected destination and writes nothing there", async () => {
    const { registerVoiceBillingTools } = await import("../voice-billing-adapters.js")
    const { makeVoiceRegistry } = await import("@agentproto/voice")
    const { makeBillingRegistry } = await import("@agentproto/billing")

    const server = new McpServer({ name: "voice", version: "0.0.0" })
    await registerVoiceBillingTools(server, {
      // No ready speech provider: the destination is judged before any call.
      voiceRegistry: makeVoiceRegistry({ providers: [], env: {}, importPackage: async () => ({}) }),
      billingRegistry: makeBillingRegistry({ env: {}, importPackage: async () => ({}) }),
      getAllowedRoots: () => [root, agentprotoHome()],
      voicePreferences: {},
    })
    const client = await connect(server)

    // `access/` is not a writable folder of a home, so a new name in it is
    // already a write this host refuses; the two files above are records.
    for (const outputPath of [registry, agentprotoPath("config.json"), agentprotoPath("access", "reply.wav")]) {
      await refuses(client, "voice_speak", { text: "hello", outputPath })
    }
    expect(existsSync(agentprotoPath("access", "reply.wav"))).toBe(false)
  })

})

const NOT_READ = /no tool reads or copies it/
const SECRET = "sk-not-to-be-answered"

describe("each tool that opens a path refuses a secret", () => {
  let previousHome: string | undefined
  let root: string
  let secret: string

  beforeEach(() => {
    previousHome = process.env.AGENTPROTO_HOME
    root = mkdtempSync(join(tmpdir(), "protected-reads-"))
    process.env.AGENTPROTO_HOME = join(root, "home")
    mkdirSync(agentprotoPath("keys"), { recursive: true })
    secret = agentprotoPath("config.json")
    writeFileSync(secret, JSON.stringify({ key: SECRET }))
    mkdirSync(join(root, "work"))
  })

  afterEach(() => {
    if (previousHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = previousHome
    setDefaultArtifactAllowedDirs(undefined)
    rmSync(root, { recursive: true, force: true })
  })

  async function refuses(client: Client, name: string, args: Record<string, unknown>): Promise<void> {
    const result = await client.callTool({ name, arguments: args })
    const said = JSON.stringify(result.content)
    expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true)
    expect(said).toMatch(NOT_READ)
    expect(said).not.toContain(SECRET)
  }

  it("file_read and file_info, also through a link inside the workspace", async () => {
    const server = new McpServer({ name: "fs", version: "0.0.0" })
    registerFsTools(server, { workspace: join(root, "work"), callerScope: HOST_CALLER })
    symlinkSync(secret, join(root, "work", "innocent.txt"))
    symlinkSync(agentprotoHome(), join(root, "work", "folder"))
    const client = await connect(server)
    for (const path of ["innocent.txt", "folder/config.json"]) {
      await refuses(client, "file_read", { path })
      await refuses(client, "file_info", { path })
    }
    writeFileSync(join(root, "work", "notes.txt"), "x")
    expect((await client.callTool({ name: "file_read", arguments: { path: "notes.txt" } })).isError).toBeFalsy()
  })

  it("voice_transcribe refuses a protected file path and a symlink to it with zero bytes sent", async () => {
    const { registerVoiceBillingTools } = await import("../voice-billing-adapters.js")
    const { defineVoiceProvider, makeVoiceRegistry } = await import("@agentproto/voice")
    const { makeBillingRegistry } = await import("@agentproto/billing")

    const dir = mkdtempSync(join(tmpdir(), "vt-protected-"))
    try {
      const secretFile = join(agentprotoHome(), "config.json")
      const link = join(dir, "leak.webm")
      symlinkSync(secretFile, link)

      let transcribeCalls = 0
      const stt = {
        slug: "groq",
        capabilities: { streaming: false, file: true, partials: false, serverEndpointing: false, manualCommit: false, languages: [], sampleRates: [] },
        async openStream() { throw new Error("no") },
        async transcribe() { transcribeCalls++; return { text: "leak" } },
      }
      const groq = defineVoiceProvider({ slug: "groq", name: "Groq", env: { apiKey: "GROQ_API_KEY" }, stt: stt as any })
      const server = new McpServer({ name: "voice", version: "0.0.0" })
      await registerVoiceBillingTools(server, {
        voiceRegistry: makeVoiceRegistry({ providers: [groq], env: { GROQ_API_KEY: "k" }, importPackage: async () => ({}) }),
        billingRegistry: makeBillingRegistry({ env: {}, importPackage: async () => ({}) }),
        getAllowedRoots: () => [dir, agentprotoHome()],
      })
      const client = await connect(server)

      await refuses(client, "voice_transcribe", { filePath: secretFile })
      await refuses(client, "voice_transcribe", { filePath: link })
      expect(transcribeCalls).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("app_data_read and app_external_read", async () => {
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({ appId: "@x/a", dir: join(root, "work"), dataDir: agentprotoHome(), externalReadRoots: [agentprotoHome()], agents: [], workflows: [], unvalidatedAgentTools: [] })
    const server = new McpServer({ name: "data", version: "0.0.0" })
    registerAppDataTools(server, { appRegistry, callerScope: HOST_CALLER } as never)
    registerAppExternalTools(server, { appRegistry, callerScope: HOST_CALLER })
    const client = await connect(server)
    await refuses(client, "app_data_read", { appId: "@x/a", path: "config.json" })
    await refuses(client, "app_external_read", { appId: "@x/a", root: agentprotoHome(), path: "config.json" })
  })

  it("session_artifact_add and skill_import, of the file or of a folder that holds it", async () => {
    setDefaultArtifactAllowedDirs([root])
    for (const sourcePath of [secret, agentprotoHome(), root]) {
      expect(() => addSessionArtifact("sess_x", { sourcePath, createdBy: "agent" }, join(root, "artifacts"))).toThrow(NOT_READ)
    }
    writeFileSync(join(root, "SKILL.md"), "---\nname: x\ndescription: x\n---\n")
    const paths = { root: join(root, "skills"), registryPath: join(root, "skills.json") }
    await expect(importSkill({ sourcePath: root }, paths)).rejects.toThrow(NOT_READ)
    expect(existsSync(join(root, "skills", "x"))).toBe(false)
  })

  it("attachments, a batch's requests, a policy and a packaged app", async () => {
    const sent = await sendOutbound(
      "agentpush",
      { alias: "a", source: "s", contactRef: "c", text: "t", attachments: [{ path: secret, type: "document" }] },
      { mcpProxy: {} as never },
    )
    expect(sent).toMatchObject({ ok: false, error: expect.stringMatching(NOT_READ) })
    const batches = new BatchService({ stateDir: join(root, "batches") })
    const submitted = await batches.submit({ requestsFile: secret, profileRef: "p", maxCostUsd: 1, onComplete: { kind: "inbox", sessionId: "s" } })
    expect(submitted).toMatchObject({ ok: false, message: expect.stringMatching(NOT_READ) })
    await batches.stop()
    expect(await stageCollectEvidence({ cwd: root, policyPath: secret } as never)).toMatchObject({ ok: false, error: expect.stringMatching(NOT_READ) })
    await expect(stageAgentApp({ appsDir: join(root, "apps"), file: secret })).rejects.toThrow(NOT_READ)
  })

  it("a download from a file, and a Telegram attachment", async () => {
    await expect(downloadTo(pathToFileURL(secret).href, join(root, "work", "copy"))).rejects.toThrow(NOT_READ)
    expect(existsSync(join(root, "work", "copy"))).toBe(false)
    vi.stubGlobal("fetch", () => Promise.reject(new Error("no network in tests")))
    try {
      const sent = await sendOutbound(
        "telegram",
        { alias: "a", source: "s", contactRef: "c", text: "t", attachments: [{ path: secret, type: "document" }] },
        { mcpProxy: {} as never, telegramCreds: { read: async () => ({ token: "t" }) } as never },
      )
      expect(sent).toMatchObject({ ok: false, error: expect.stringMatching(NOT_READ) })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("app_install_plan of a folder that holds them", async () => {
    const server = new McpServer({ name: "plan", version: "0.0.0" })
    registerInstallPlanTools(server, {
      appRegistry: createAppRegistry(),
      loadLocalCatalog: async () => ({ apps: [], sources: [] }),
      loadRemoteCatalogEntries: async () => ({ remoteEntries: [], warnings: [] }),
    } as never)
    await refuses(await connect(server), "app_install_plan", { dir: root })
  })

  it("an AGENT.md and a WORKFLOW.md", async () => {
    expect(await loadAgentManifestDefaults(secret, { adapter: "a" })).toMatchObject({ ok: false, message: expect.stringMatching(NOT_READ) })
    const startFromFile = vi.fn()
    const server = new McpServer({ name: "workflows", version: "0.0.0" })
    registerWorkflowTools(server, { workflowRunner: { startFromFile } as never, answerCtx: {} as never })
    await refuses(await connect(server), "workflow_run_file", { path: secret })
    expect(startFromFile).not.toHaveBeenCalled()
  })

  it("a review pack and its rubric", async () => {
    const work = join(root, "work")
    const loader = createReviewPackLoader({ repoRoot: work, manifestDir: work })
    mkdirSync(join(work, "closed"))
    linkSync(secret, join(work, "closed", "REVIEW.md"))
    await expect(loader.load("./closed")).rejects.toThrow(NOT_READ)
    mkdirSync(join(work, "pack"))
    writeFileSync(join(work, "pack", "REVIEW.md"), "---\nkind: review-pack\nid: core\nversion: 1.0.0\nchecks:\n  - {id: c, kind: agent, rubric: ./r.md, blockOn: high}\n---\n\nPack.\n")
    linkSync(secret, join(work, "pack", "r.md"))
    await expect((await loader.load("./pack")).readRubric("./r.md")).rejects.toThrow(NOT_READ)
  })

  it("the policy stage's manifest, and the rubrics of a review and of its lane", async () => {
    const repo = join(root, "work", "repo")
    mkdirSync(repo)
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" })
    git("init", "-q", "-b", "main")
    writeFileSync(
      join(repo, "REVIEW.md"),
      "---\nkind: review\nid: demo\ntarget: {kind: git-range, base: main}\nchecks:\n  - {id: c, kind: agent, rubric: ./r.md, preset: p, blockOn: high}\nbindings:\n  local: {checks: [c]}\n---\n\nDemo.\n",
    )
    git("add", "-A")
    git("commit", "-qm", "base")
    linkSync(secret, join(repo, "r.md"))

    const policy = "---\nschema: 1\nchoices: [light, deep]\ndefault: light\ncriteria: {light: a, deep: b}\nclassifier: {kind: none}\n---\n"
    const selected = await stageSelectReview({
      policy,
      cwd: repo,
      manifestPath: secret,
      escalate: { decision: { choice: "light", status: "decided" } },
      bindings: { light: "local" },
    } as never)
    expect(selected).toMatchObject({ state: "refused", reason: expect.stringMatching(NOT_READ) })

    const reviewers = { run: vi.fn() }
    const runner = createReviewRunner({ ledger: createReviewLedger({ root: join(root, "ledger") }), reviewers })
    const run = await runner.wait(runner.start({ cwd: repo }).runId)
    expect(run!.error).toMatch(NOT_READ)

    const lanes = createReviewLaneExecutor({ runId: "r", reviewId: "demo", repoRoot: repo, manifestPath: join(repo, "REVIEW.md"), runDir: join(root, "lanes"), reviewers })
    const lane = await lanes.runLane({ kind: "agent", check: { id: "c", kind: "agent", rubric: "./r.md" }, target: {} } as never)
    expect(lane).toMatchObject({ outcome: "skipped", error: expect.stringMatching(/rubric not found/) })
    expect(reviewers.run).not.toHaveBeenCalled()
  })

  it("an app folder that holds them", async () => {
    for (const dir of [agentprotoHome(), root]) {
      expect(await earlyInstallRefusal(dir, () => undefined)).toMatch(NOT_READ)
      expect(secretRefusal(dir)).toMatch(NOT_READ)
    }
    expect(secretRefusal(join(root, "work"))).toBeUndefined()
  })

  it("the doctype verbs: load, list and resolve", async () => {
    const { server } = await createMcpServer({ specs: [driverSpec], workspace: join(root, "work") })
    const client = await connect(server)
    await refuses(client, "load_driver", { path: secret })
    await refuses(client, "list_driver", { dir: agentprotoPath("keys") })
    // The whole folder is walked: one that holds a secret is refused.
    await refuses(client, "list_driver", { dir: agentprotoHome() })
    await refuses(client, "list_driver", { dir: root })
    await refuses(client, "resolve_driver", { block: { file: "config.json" }, baseDir: agentprotoHome() })
  })
})

describe("a worktree and a run folder inside the home work in full", () => {
  let previousHome: string | undefined
  let root: string

  beforeEach(() => {
    previousHome = process.env.AGENTPROTO_HOME
    root = mkdtempSync(join(tmpdir(), "protected-work-"))
    process.env.AGENTPROTO_HOME = join(root, "home")
    mkdirSync(agentprotoHome(), { recursive: true })
    writeFileSync(agentprotoPath("config.json"), CONFIG)
  })

  afterEach(() => {
    if (previousHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = previousHome
    rmSync(root, { recursive: true, force: true })
  })

  it.each(["worktrees/repo/branch", "runs/r"])("%s: read, write, list, delete and app data", async place => {
    const workspace = agentprotoPath(...place.split("/"))
    mkdirSync(workspace, { recursive: true })
    const server = new McpServer({ name: "work", version: "0.0.0" })
    registerFsTools(server, { workspace, callerScope: HOST_CALLER })
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({ appId: "@x/a", dir: workspace, dataDir: join(workspace, "data"), agents: [], workflows: [], unvalidatedAgentTools: [] })
    registerAppDataTools(server, { appRegistry, callerScope: HOST_CALLER } as never)
    const client = await connect(server)
    const works = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const result = await client.callTool({ name, arguments: args })
      expect(result.isError ?? false, `${name} ${JSON.stringify(args)} ${JSON.stringify(result.content)}`).toBe(false)
      return JSON.stringify(result.content)
    }
    await works("directory_create", { path: "sub" })
    await works("file_write", { path: "sub/config.json", content: "mine" })
    expect(await works("file_read", { path: "sub/config.json" })).toContain("mine")
    await works("file_info", { path: "sub" })
    await works("directory_list", {})
    await works("file_delete", { path: "sub" })
    await works("app_data_write", { appId: "@x/a", path: "notes.json", content: { kept: 1 } })
    expect(await works("app_data_read", { appId: "@x/a", path: "notes.json" })).toContain("kept")
    await works("app_data_list", { appId: "@x/a" })
    // gc holds a worktree that has one of these paths inside it (`isProtectedPath`): none is.
    const inside = (folder: string): string[] => protectedPathSpellings().filter(path => path === folder || path.startsWith(`${folder}${sep}`))
    expect([...inside(workspace), ...inside(realpathSync(workspace))]).toEqual([])
    expect(secretRefusal(workspace)).toBeUndefined()
  })
})
