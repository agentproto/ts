/**
 * The model a newly created agent gets when its author names none: the one set
 * on THIS installation, never a built-in vendor id — a built-in would make an
 * agent that cannot start on an install without that vendor.
 *
 *   1. the model role `agent.default` (the repo's `agentproto.json` `models`,
 *      then the daemon config's `models`);
 *   2. else the `defaultModel` of the default harness presets, when those that
 *      name one all name the same.
 *
 * With neither, the caller must name a model.
 *
 * Only the model id is taken: a manifest's `model` is a plain string, so the
 * `route` / `profile` of an object-form `agent.default` do not reach the agent.
 */

import { loadConfig } from "../config/config.js"
import { listHarnessPresets } from "../harness-preset-store.js"
import { resolveModelRole } from "../model-roles.js"
import { loadWorkspaceModelRoles } from "../model-roles-tools.js"

export const DEFAULT_AGENT_MODEL_ROLE = "agent.default"

export const SET_DEFAULT_AGENT_MODEL_COMMAND = `agentproto config set models.${DEFAULT_AGENT_MODEL_ROLE} <model-id>`

export type InstallDefaultModel =
  | { model: string }
  /** No single default; `candidates` is what the default presets disagree on. */
  | { model?: undefined; candidates: string[] }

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
  return candidates.length === 1 ? { model: candidates[0]! } : { candidates }
}

/** Why no model could be filled in, and what to do. `ask` names the caller's own parameter. */
export function noDefaultModelMessage(ask: string, candidates: readonly string[]): string {
  const why = candidates.length
    ? `the default harness presets name different models (${candidates.join(", ")})`
    : "no default model is set on this installation"
  return `no model was given and ${why}. ${ask}, or set a default: \`${SET_DEFAULT_AGENT_MODEL_COMMAND}\`.`
}
