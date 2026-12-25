/**
 * Which harness an app's agent runs on, from its own AGENT.md: the model
 * reference, the `metadata.harness` override and the model-based route.
 * Shared by `app_run` and workflow agent refs (`apps/tools.ts`). When the
 * manifest imposes nothing, `present-agent.ts` picks a harness instead.
 */

import { parseModelRoleRef } from "../model-roles.js"
import { isHostChosenModel } from "./host-chosen-model.js"

/** F26 model-based adapter route: a `claude-*` model id (bare, or after a
 *  `provider/` prefix — AIP-42's `modelRef` allows either shorthand) runs on
 *  `claude-code`, matching the daemon's own routing rule that Claude models
 *  run on claude-code. */
export const MODEL_ROUTED_ADAPTER = "claude-code"

/** Resolves a model ROLE (`review.large`) to a model id — see `model-roles.ts`. */
export type ModelRoleResolver = (role: string) => Promise<string | undefined>

/**
 * An AGENT.md `model:` may be `role:<name>` (see `model-roles.ts`) instead of
 * a model id: resolve it now, before adapter selection or spawn. A role that
 * cannot be resolved yields `undefined` (no model route — the agent then
 * needs `metadata.adapter` or a caller-passed `adapter`) rather than leaking
 * the raw `role:` string to a model API. `auto` ({@link isHostChosenModel})
 * names no model either: the harness keeps its own default.
 */
export async function resolveAgentModelRef(
  model: string | undefined,
  resolveRole?: ModelRoleResolver,
): Promise<string | undefined> {
  if (model === undefined || isHostChosenModel(model)) return undefined
  const role = parseModelRoleRef(model)
  if (role === undefined) return model
  return resolveRole ? resolveRole(role) : undefined
}

/** Model-route adapter mapping (see {@link MODEL_ROUTED_ADAPTER}): a
 *  `claude-*` bare id routes to claude-code; `opencode/`/`opencode-go/`
 *  models route to opencode. Anything else — including no model at all —
 *  has NO model-based route: the agent must declare
 *  `metadata.adapter`/`metadata.harness`, or the caller must pass `adapter`
 *  to `app_run`, rather than silently falling back to mastra-agent. */
function defaultAdapterForModel(model: string | undefined): string | undefined {
  if (model === undefined) return undefined
  if (model.startsWith("opencode/") || model.startsWith("opencode-go/")) return "opencode"
  const bare = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model
  return bare.startsWith("claude-") ? MODEL_ROUTED_ADAPTER : undefined
}

/**
 * F26 spec gap: AIP-42's AGENT.schema.json (`specs/resources/aip-42/draft/
 * AGENT.schema.json`) has no `adapter`/`harness` field — its frontmatter is
 * `.strict()` (`packages/agent/src/schema.ts`), so a bare top-level
 * `adapter:`/`harness:` key fails `app_install`'s manifest validation before
 * this ever runs. `metadata` is the only `additionalProperties: true` escape
 * hatch AIP-42 offers today, so that's where an app author's adapter/harness
 * override has to live (`metadata.adapter` or `metadata.harness`, either
 * name). This should probably become a first-class AIP-42 field; flagged
 * here rather than fixed, since editing the spec is a bigger, separate
 * change than this bug fix.
 */
function agentMetadataAdapter(metadata: { [k: string]: unknown } | undefined): string | undefined {
  const value = metadata?.harness ?? metadata?.adapter
  return typeof value === "string" && value.trim().length > 0 ? value : undefined
}

/**
 * The F26 per-agent adapter order, in one place, shared by
 * {@link resolveAgentRefsForWorkflow} (workflow agent refs) and `app_run`
 * (one spawn per agent): the agent's OWN AGENT.md `metadata.adapter`/
 * `metadata.harness` override > a model-based route (see
 * {@link defaultAdapterForModel}). There is NO blanket fallback: an agent
 * that resolves to nothing here fails with {@link noAdapterError} instead
 * of silently running on mastra-agent.
 *
 * Takes the already-loaded AGENT.md facts instead of a path so neither caller
 * reads the file twice: `model` is the agent's declared model AFTER
 * {@link resolveAgentModelRef} role resolution, `metadata` its raw
 * frontmatter `metadata`, and `modelOverride` a caller-pinned model (app_run's
 * `input.model`) which — when set — decides the model-based route INSTEAD of
 * the agent's own.
 */
export function resolveAgentSpawnAdapter(
  model: string | undefined,
  metadata: { [k: string]: unknown } | undefined,
  modelOverride?: string,
): string | undefined {
  return agentMetadataAdapter(metadata) ?? defaultAdapterForModel(modelOverride ?? model)
}

/** The shared failure for an agent whose adapter cannot be resolved: no
 *  `metadata.adapter`/`metadata.harness` and no model route. Callers either
 *  put this in an `app_run` run's `errors` list (per-agent) or throw it
 *  (workflow agent-ref resolution). */
export function noAdapterError(agentId: string): string {
  return `agent "${agentId}" has no harness: set metadata.harness in its AGENT.md, use a claude-*, opencode/* or opencode-go/* model, or pass harness to app_run`
}
