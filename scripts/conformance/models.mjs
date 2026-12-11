/**
 * Which model each conformance lane drives. The single source is
 * ./models.json; a repo variable can override a lane for one run (the
 * workflow passes CONFORMANCE_MODEL_<LANE> and CONFORMANCE_ALT_MODEL_<LANE>,
 * empty when unset). Nothing else in the suite names a model.
 */
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export const MODELS_FILE = join(dirname(fileURLToPath(import.meta.url)), "models.json")

/** Read and validate the config. Throws on a lane without a model. */
export function loadModelConfig(file = MODELS_FILE) {
  const config = JSON.parse(readFileSync(file, "utf8"))
  if (!config || typeof config.lanes !== "object") throw new Error(`${file}: "lanes" must be an object`)
  for (const [lane, entry] of Object.entries(config.lanes)) {
    if (!entry || typeof entry.model !== "string" || entry.model.length === 0) throw new Error(`${file}: lane ${lane} has no "model"`)
    if (entry.altModel != null && typeof entry.altModel !== "string") throw new Error(`${file}: lane ${lane} "altModel" must be a string`)
  }
  return config
}

/** The env var suffix of a lane: opencode -> OPENCODE, claude-code -> CLAUDE_CODE. */
export const laneEnvKey = (lane) => lane.toUpperCase().replace(/[^A-Z0-9]/g, "_")

/** `{ model, altModel }` for a lane: the override from `env` first, else the config entry. Pure given `config`. */
export function laneModels(lane, env = {}, config = loadModelConfig()) {
  const entry = config.lanes[lane]
  if (!entry) throw new Error(`no model configured for lane ${lane} in models.json`)
  const key = laneEnvKey(lane)
  return {
    model: env[`CONFORMANCE_MODEL_${key}`] || entry.model,
    altModel: env[`CONFORMANCE_ALT_MODEL_${key}`] || entry.altModel || null,
  }
}
