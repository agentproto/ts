/**
 * The host's variables an app's session keeps: the closed list of
 * `appProcessEnv`, this CLI's own settings, and the key of the one provider it
 * is about to use. What the launch itself sets (the chosen credential, the
 * session's directories and identity) comes on top.
 */
import { appProcessEnv } from "@agentproto/command-sandbox"
import { ambientKeyNames } from "./ambient-key-names.js"
import type { AgentCliDefinition } from "./types.js"

export function appSessionEnv(
  definition: AgentCliDefinition,
  input: {
    env: Record<string, string>
    model: unknown
    /** The launch names an account, a subscription included: no key is taken from the host. */
    accountChosen: boolean
    /** The variable the host would set for this launch (`ResolvedAuthSpec.setEnv`). It knows the route, which the id no longer says. */
    routeKey?: string | undefined
  },
): Record<string, string> {
  const keep = [
    ...(definition.appSessionEnv ?? []),
    // A path: where the login file the session may share is.
    ...(definition.stateHome ? [definition.stateHome.env] : []),
    ...(input.accountChosen ? [] : ambientKeyNames(definition, input.model, input.routeKey)),
  ]
  return appProcessEnv(input.env, { keep })
}
