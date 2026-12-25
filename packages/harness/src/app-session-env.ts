/**
 * The host's variables an app's session keeps: the closed list of
 * `appProcessEnv`, this CLI's own settings, and the key of the one provider it
 * is about to use. What the launch itself sets (the chosen credential, the
 * session's directories and identity) comes on top.
 */
import { appProcessEnv } from "@agentproto/command-sandbox"
import type { AgentCliDefinition } from "./types.js"

export function appSessionEnv(
  definition: AgentCliDefinition,
  input: {
    env: Record<string, string>
    model: unknown
    /** The launch names an account, a subscription included: no key is taken from the host. */
    accountChosen: boolean
  },
): Record<string, string> {
  const keep = [
    ...(definition.appSessionEnv ?? []),
    // A path: where the login file the session may share is.
    ...(definition.stateHome ? [definition.stateHome.env] : []),
    ...(input.accountChosen ? [] : ambientKeyNames(definition, input.model)),
  ]
  return appProcessEnv(input.env, { keep })
}

/**
 * The key a CLI finds by itself in the host's environment when no account was
 * chosen: its provider's, never another one's. For a CLI with several
 * providers, the model decides: `openrouter/...` names its own; a model without
 * a prefix means the CLI's provider, else the one of its default model; a
 * provider the CLI does not know gets no key. The provider's base URL goes with
 * the key, so a key made for another host is not sent to the vendor.
 */
function ambientKeyNames(definition: AgentCliDefinition, model: unknown): string[] {
  const byProvider = definition.models?.env ?? {}
  const prefix = (id: unknown): string | undefined =>
    typeof id === "string" && id.includes("/") ? id.slice(0, id.indexOf("/")) : undefined
  const provider = prefix(model) ?? definition.provider ?? prefix(definition.models?.default)
  const single = definition.provider !== undefined && Object.keys(byProvider).length <= 1
  const own = provider === undefined ? undefined : byProvider[provider]
  const keys = single ? (definition.auth?.state?.env ?? []) : own === undefined ? [] : [own]
  const urls = keys.flatMap(k => /^(.+)_(?:API_KEY|AUTH_TOKEN)$/.exec(k)?.[1] ?? []).map(vendor => `${vendor}_BASE_URL`)
  return [...keys, ...urls]
}
