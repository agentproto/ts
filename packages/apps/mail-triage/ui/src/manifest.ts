/**
 * Shape of the app's own declarations, as the screen reads them. The data is
 * in `manifest.gen.ts`, generated from APP.md and the files it names by
 * `packages/apps/scripts/mail-triage-manifest.mjs`.
 */

export interface ManifestAgent {
  id: string
  description: string
  /** The model the agent declares (`role:<role>` or a model id), or null when it names none. */
  model: string | null
  boundaries: string[]
  /** The daemon tools the agent may call. */
  tools: string[]
  workflows: string[]
}

export interface ManifestStep {
  id: string
  kind: string
  /** The agent the step runs, for an agent step. */
  agent: string | null
}

export interface ManifestWorkflow {
  id: string
  name: string
  description: string
  steps: ManifestStep[]
}

export interface ManifestRoutine {
  id: string
  path: string
}

export interface ManifestTool {
  id: string
  /** The name the app exposes it under, the one an agent calls. */
  name: string
  access: string | null
  /** The approval class the tool declares, or null when it is not a plain class. */
  approval: string | null
}

export interface AppManifest {
  appId: string
  version: string
  /** The main agent: change requests go to it, and the Agents page lists it first. */
  main: string
  agents: ManifestAgent[]
  workflows: ManifestWorkflow[]
  routines: ManifestRoutine[]
  tools: ManifestTool[]
}

/** The agents with the main one first, the others in their declared order. */
export function agentsMainFirst(manifest: AppManifest): ManifestAgent[] {
  const main = manifest.agents.filter(a => a.id === manifest.main)
  return [...main, ...manifest.agents.filter(a => a.id !== manifest.main)]
}
