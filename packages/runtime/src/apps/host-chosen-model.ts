/**
 * AIP-42 requires `model` in every AGENT.md, so an app that imposes no model
 * has to say so: `model: auto` leaves the harness and its model to the host.
 */
export const HOST_CHOSEN_MODEL = "auto"

export function isHostChosenModel(model: unknown): boolean {
  return model === HOST_CHOSEN_MODEL
}
