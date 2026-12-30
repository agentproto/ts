/**
 * `emitApp(app, dir)` — write an app's agents + workflows to disk under an
 * agentproto-owned base, so the manifests don't squat the shared root
 * `.agents/` convention:
 *
 *   <dir>/WORKSPACE.md                              (when the app has a
 *                                                    workspace — AIP-34 root
 *                                                    manifest; owner = tenant)
 *   <dir>/.agentproto/agents/<id>/AGENT.md         (one per agent)
 *   <dir>/.agentproto/workflows/<wf.id>/WORKFLOW.md (shared — a workflow may
 *                                                    be run by several agents)
 *   <dir>/.agentproto/APP.md                       (root index — always
 *                                                    written, so a future
 *                                                    `app_install` can
 *                                                    discover the bundle)
 *
 * The "tenant" isn't a `tenants/<t>/…` path segment — it's the `owner` of
 * the AIP-34 WORKSPACE.md (guild / user / org), and local storage is its
 * AIP-35 `storage` block. So there is no bespoke tenant folder to invent.
 *
 * All manifests are plain markdown: frontmatter = the validated handle (or,
 * for APP.md, the identity + a manifest of `{ id, path }` refs to every
 * agent/workflow it bundles), body = the agent's `body` (its system prompt),
 * the workflow description, or the app description. Because a
 * `defineWorkflow` handle is pure data, the WORKFLOW.md needs no `entry:`
 * module — the manifest *is* the workflow, so `loadWorkflowHandle` returns
 * it directly with nothing to reconcile against.
 *
 * `emitApp` stays dependency-light on purpose (no Mastra import) — that
 * split lets a host write/discover an app without paying for the Mastra
 * build path.
 */

import { copyFile, cp, mkdir, writeFile } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { writeFrontMatter } from "@agentproto/manifest/front-matter"
import { defineAgent, renderAgentMd, type AgentDefinition } from "@agentproto/agent"
import type { WorkflowHandle } from "@agentproto/workflow"
import type { WorkspaceHandle } from "@agentproto/workspace"
import type { AgentEntry, AppAccepts, AppArtifactDecl, AppArtifactSurface, AppBoundariesDefinition, AppDataDefinition, AppApprovalsDecl, AppModuleBinding, AppModuleSlot, AppDevDefinition, AppEventDecl, AppExposes, AppRoutineDecl, AppPlacement, AppRequirement, AppRequirements, AppService, AppSetupStep, AppSkillSurface, AppUiDefinition, EmittedApp } from "./types.js"
import { stripOwner } from "./refs.js"

interface EmitInput {
  readonly agents: readonly AgentEntry[]
  readonly workflows: readonly WorkflowHandle[]
  readonly workspace?: WorkspaceHandle
  readonly id?: string
  readonly name?: string
  readonly version?: string
  readonly description?: string
  readonly requires?: readonly string[]
  readonly requirements?: AppRequirements
  readonly appRequirements?: readonly AppRequirement[]
  readonly placement?: AppPlacement
  readonly exposes?: AppExposes
  readonly accepts?: AppAccepts
  readonly ui?: AppUiDefinition
  readonly artifact?: AppArtifactSurface
  readonly skill?: AppSkillSurface
  readonly artifacts?: readonly AppArtifactDecl[]
  readonly dev?: AppDevDefinition
  readonly services?: readonly AppService[]
  readonly routines?: readonly AppRoutineDecl[]
  readonly events?: readonly AppEventDecl[]
  readonly approvals?: AppApprovalsDecl
  readonly moduleSlots?: readonly AppModuleSlot[]
  readonly moduleOf?: readonly AppModuleBinding[]
  readonly setup?: readonly AppSetupStep[]
  readonly data?: AppDataDefinition
  readonly externalReadRoots?: readonly string[]
  readonly boundaries?: AppBoundariesDefinition
  readonly category?: string
  readonly access?: { readonly remote?: boolean }
}

/**
 * Where an emitted/created agent manifest is laid out.
 *
 *  - `"canonical"` — `<dir>/.agents/<id>/AGENT.md`, the AIP-42 hand-written
 *    layout `loadAgent`/`self_inspect` read first.
 *  - `"app"` — `<dir>/.agentproto/agents/<id>/AGENT.md`, the app
 *    `emitApp` default (stays out of the shared root `.agents/`).
 */
export type AgentManifestLayout = "canonical" | "app"

export interface RenderAgentManifestTarget {
  /** Base directory the manifest tree is rooted at. */
  readonly dir: string
  /** Layout to resolve the manifest path against. Defaults to `"canonical"`. */
  readonly layout?: AgentManifestLayout
}

export interface RenderedAgentManifest {
  /** The manifest id with any `@owner/` prefix stripped (the on-disk dir name). */
  readonly id: string
  /** Absolute/joined path the manifest should be written to. */
  readonly path: string
  /** The rendered AGENT.md (frontmatter + body). */
  readonly contents: string
}

/**
 * Render one AIP-42 agent manifest — validate the handle with `defineAgent`
 * (`agent/v1` frontmatter; throws on an invalid handle), serialise it with
 * the handle's body, and resolve the target path for the requested layout.
 * Rendering is delegated to `renderAgentMd` (`@agentproto/agent`), the one
 * AGENT.md renderer that `agentVerbs` also uses, so a hand-created manifest is
 * byte-identical to an app-emitted one.
 */
export function renderAgentManifest(
  handle: AgentDefinition,
  body: string,
  target: RenderAgentManifestTarget,
): RenderedAgentManifest {
  const validated = defineAgent(handle)
  const id = stripOwner(validated.id)
  const root = target.layout === "app" ? join(".agentproto", "agents") : ".agents"
  return {
    id,
    path: join(target.dir, root, id, "AGENT.md"),
    contents: renderAgentMd({ agent: validated, body }),
  }
}

export async function emitApp(app: EmitInput, dir: string): Promise<EmittedApp> {
  let workspacePath: string | undefined
  if (app.workspace) {
    await mkdir(dir, { recursive: true })
    workspacePath = join(dir, "WORKSPACE.md")
    await writeFile(
      workspacePath,
      toManifest(app.workspace, app.workspace.description ?? app.workspace.name),
      "utf8",
    )
  }

  const agentPaths: Record<string, string> = {}
  for (const { agent, body } of app.agents) {
    const rendered = renderAgentManifest(agent, body ?? "", { dir, layout: "app" })
    await mkdir(dirname(rendered.path), { recursive: true })
    await writeFile(rendered.path, rendered.contents, "utf8")
    agentPaths[agent.id] = rendered.path
  }

  let uiPath: string | undefined
  let uiFrontmatter: Record<string, unknown> | undefined
  if (app.ui) {
    const uiDir = join(dir, ".agentproto", "ui")
    await mkdir(uiDir, { recursive: true })
    uiPath = join(uiDir, "index.html")
    await writeFile(uiPath, app.ui.html, "utf8")
    uiFrontmatter = {
      path: relative(dir, uiPath),
      ...(app.ui.title !== undefined ? { title: app.ui.title } : {}),
      ...(app.ui.description !== undefined ? { description: app.ui.description } : {}),
      ...(app.ui.tools !== undefined ? { tools: app.ui.tools } : {}),
      ...(app.ui.pageTools !== undefined ? { pageTools: app.ui.pageTools } : {}),
      ...(app.ui.renders !== undefined ? { renders: app.ui.renders } : {}),
      ...(app.ui.linkRoute !== undefined ? { linkRoute: app.ui.linkRoute } : {}),
      ...(app.ui.toolScope !== undefined ? { toolScope: app.ui.toolScope } : {}),
      ...(app.ui.port !== undefined ? { port: app.ui.port } : {}),
      ...(app.ui.hidden !== undefined ? { hidden: app.ui.hidden } : {}),
      ...(app.ui.crossApp !== undefined ? { crossApp: app.ui.crossApp } : {}),
      ...(app.ui.remote !== undefined ? { remote: app.ui.remote } : {}),
      ...(app.ui.csp !== undefined ? { csp: app.ui.csp } : {}),
      ...(app.ui.build !== undefined ? { build: app.ui.build } : {}),
      ...(app.ui.install !== undefined ? { install: app.ui.install } : {}),
      ...(app.ui.extensions !== undefined ? { extensions: app.ui.extensions } : {}),
    }
  }

  let artifactPath: string | undefined
  let artifactFrontmatter: Record<string, unknown> | undefined
  if (app.artifact) {
    const artifactDir = join(dir, ".agentproto", "artifact")
    await mkdir(artifactDir, { recursive: true })
    artifactPath = join(artifactDir, "index.html")
    await copyFile(app.artifact.path, artifactPath)
    artifactFrontmatter = {
      path: relative(dir, artifactPath),
      ...(app.artifact.title !== undefined ? { title: app.artifact.title } : {}),
      ...(app.artifact.description !== undefined ? { description: app.artifact.description } : {}),
    }
  }

  let skillPath: string | undefined
  let skillFrontmatter: Record<string, unknown> | undefined
  if (app.skill) {
    skillPath = join(dir, ".agentproto", "skill")
    await mkdir(skillPath, { recursive: true })
    await cp(app.skill.path, skillPath, { recursive: true })
    skillFrontmatter = {
      path: relative(dir, skillPath),
      ...(app.skill.title !== undefined ? { title: app.skill.title } : {}),
      ...(app.skill.description !== undefined ? { description: app.skill.description } : {}),
    }
  }

  const workflowPaths: string[] = []
  const workflowRefs: { id: string; path: string }[] = []
  for (const wf of app.workflows) {
    const wfDir = join(dir, ".agentproto", "workflows", wf.id)
    await mkdir(wfDir, { recursive: true })
    const wfPath = join(wfDir, "WORKFLOW.md")
    await writeFile(wfPath, toManifest(wf, wf.description ?? ""), "utf8")
    workflowPaths.push(wfPath)
    workflowRefs.push({ id: wf.id, path: relative(dir, wfPath) })
  }

  await mkdir(join(dir, ".agentproto"), { recursive: true })
  const appPath = join(dir, ".agentproto", "APP.md")
  const agentRefs = app.agents.map(({ agent }) => ({
    id: agent.id,
    path: relative(dir, agentPaths[agent.id]!),
  }))
  const appFrontmatter: Record<string, unknown> = {
    schema: "app/v1",
    ...(app.id !== undefined ? { id: app.id } : {}),
    ...(app.name !== undefined ? { name: app.name } : {}),
    version: app.version ?? "0.1.0",
    ...(app.description !== undefined ? { description: app.description } : {}),
    agents: agentRefs,
    workflows: workflowRefs,
    ...(app.workspace ? { workspace: app.workspace.id } : {}),
    ...requiresFrontmatter(app),
    ...(app.placement !== undefined && app.placement !== "any" ? { placement: app.placement } : {}),
    ...(app.exposes &&
    (app.exposes.agents.length > 0 || app.exposes.workflows.length > 0 || (app.exposes.tools?.length ?? 0) > 0)
      ? {
          exposes: {
            agents: app.exposes.agents,
            workflows: app.exposes.workflows,
            ...(app.exposes.prefix !== undefined ? { prefix: app.exposes.prefix } : {}),
            ...(app.exposes.tools && app.exposes.tools.length > 0 ? { tools: app.exposes.tools } : {}),
            ...(app.exposes.resources && app.exposes.resources.length > 0 ? { resources: app.exposes.resources } : {}),
          },
        }
      : {}),
    ...(app.accepts?.tasks ? { accepts: { tasks: true } } : {}),
    ...(uiFrontmatter !== undefined ? { ui: uiFrontmatter } : {}),
    ...(artifactFrontmatter !== undefined ? { artifact: artifactFrontmatter } : {}),
    ...(skillFrontmatter !== undefined ? { skill: skillFrontmatter } : {}),
    ...(app.artifacts !== undefined ? { artifacts: app.artifacts } : {}),
    ...(app.dev !== undefined ? { dev: app.dev } : {}),
    ...(app.services !== undefined ? { services: app.services } : {}),
    ...(app.routines !== undefined ? { routines: app.routines } : {}),
    ...(app.events !== undefined ? { events: app.events } : {}),
    ...(app.approvals !== undefined ? { approvals: app.approvals } : {}),
    ...(app.moduleSlots !== undefined ? { moduleSlots: app.moduleSlots } : {}),
    ...(app.moduleOf !== undefined ? { moduleOf: app.moduleOf } : {}),
    // AIP-53 `setup[]` — written VERBATIM, and only when set (an app with
    // no setup block emits no `setup:` key at all).
    ...(app.setup !== undefined ? { setup: app.setup } : {}),
    ...(app.data !== undefined ? { data: app.data } : {}),
    ...(app.externalReadRoots !== undefined ? { externalReadRoots: app.externalReadRoots } : {}),
    ...(app.boundaries !== undefined ? { boundaries: app.boundaries } : {}),
    ...(app.category !== undefined ? { category: app.category } : {}),
    ...(app.access !== undefined ? { access: app.access } : {}),
  }
  await writeFile(appPath, toManifest(appFrontmatter, app.description ?? ""), "utf8")

  return {
    agentPaths,
    workflowPaths,
    appPath,
    ...(workspacePath ? { workspacePath } : {}),
    ...(uiPath ? { uiPath } : {}),
    ...(artifactPath ? { artifactPath } : {}),
    ...(skillPath ? { skillPath } : {}),
  }
}

/** Legacy flat array while only bare app ids are declared; object form once
 *  any host requirement (agentproto/browser/fs/gpu/secrets) OR any per-dependency detail
 *  (a version range / workflow or tool allowlist) is set. Defaults are omitted.
 *  `apps` entries carrying no extra fields emit as bare ids (byte-stable with
 *  pre-object-form APP.md files). */
function requiresFrontmatter(app: EmitInput): Record<string, unknown> {
  const r = app.requirements
  const apps = appsFrontmatter(app)
  const hasAppDetail = (app.appRequirements ?? []).some(hasRequirementDetail)
  if (r && (r.agentproto !== undefined || r.browser || r.fs || r.gpu || r.secrets.length > 0)) {
    return {
      requires: { ...(r.agentproto !== undefined ? { agentproto: r.agentproto } : {}), browser: r.browser, fs: r.fs, gpu: r.gpu, secrets: r.secrets, apps },
    }
  }
  if (hasAppDetail) {
    return { requires: { apps } }
  }
  return app.requires !== undefined ? { requires: app.requires } : {}
}

function appsFrontmatter(app: EmitInput): unknown[] {
  const entries = app.appRequirements ?? app.requires ?? []
  return entries.map(e => {
    if (typeof e === "string") return e
    return hasRequirementDetail(e) ? e : e.id
  })
}

function hasRequirementDetail(e: AppRequirement): boolean {
  return e.version !== undefined || (e.workflows?.length ?? 0) > 0 || (e.tools?.length ?? 0) > 0 || e.optional === true
}

function toManifest(handle: object, body: string): string {
  const data: Record<string, unknown> = JSON.parse(JSON.stringify(handle))
  return writeFrontMatter(`\n${body}\n`, data)
}
