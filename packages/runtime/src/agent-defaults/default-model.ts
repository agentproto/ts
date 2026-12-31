/**
 * The model a newly created agent gets when its author names none.
 *
 *   1. the model role `agent.default` (the repo's `agentproto.json` `models`,
 *      then the daemon config's `models`);
 *   2. else the `defaultModel` of the default harness presets, when those that
 *      name one all name the same;
 *   3. else `DEFAULT_CREATED_AGENT_MODEL` — the model every create used before
 *      `agent.default` existed — with a warning saying what to set. A create
 *      that worked before must keep working.
 *
 * Only the model id is taken: a manifest's `model` is a plain string, so the
 * `route` / `profile` of an object-form `agent.default` do not reach the agent.
 */

import { loadConfig } from "../config/config.js"
import { listHarnessPresets } from "../harness-preset-store.js"
import { resolveModelRole } from "../model-roles.js"
import { loadWorkspaceModelRoles } from "../model-roles-tools.js"

/** The model created agents got before the `agent.default` role; the last-resort fallback. */
export const DEFAULT_CREATED_AGENT_MODEL = "claude-sonnet-5"

export const DEFAULT_AGENT_MODEL_ROLE = "agent.default"

export const SET_DEFAULT_AGENT_MODEL_COMMAND = `agentproto config set models.${DEFAULT_AGENT_MODEL_ROLE} <model-id>`

export type InstallDefaultModel = {
  model: string
  /** Set only when the fallback (`DEFAULT_CREATED_AGENT_MODEL`) was used. */
  warning?: string
}

export async function resolveDefaultAgentModel(workspace: string): Promise<InstallDefaultModel> {
  const role = resolveModelRole(DEFAULT_AGENT_MODEL_ROLE, {
    workspace: await loadWorkspaceModelRoles(workspace),
    daemon: (await loadConfig()).models,
  })
  if (role) return { model: role.model }
  const candidates = [
    ...new Set(
      (await listHarnessPresets()).flatMap(p => (p.isDefault && p.defaultModel?.trim() ? [p.defaultModel.trim()] : [])),
    ),
  ]
  if (candidates.length === 1) return { model: candidates[0]! }
  return { model: DEFAULT_CREATED_AGENT_MODEL, warning: fallbackModelWarning(candidates) }
}

/** Why the fallback model was used, and what to set instead. `candidates` is what the default presets disagree on. */
export function fallbackModelWarning(candidates: readonly string[]): string {
  const why = candidates.length > 1
    ? `the default harness presets name different models (${candidates.join(", ")})`
    : "no default model is set on this installation"
  return `no model was given and ${why}; using \`${DEFAULT_CREATED_AGENT_MODEL}\`. Set yours with \`${SET_DEFAULT_AGENT_MODEL_COMMAND}\`.`
}
