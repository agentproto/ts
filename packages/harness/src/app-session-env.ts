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

/**
 * The key a CLI finds by itself in the host's environment when no account was
 * chosen: its provider's, never another one's. A provider the CLI does not know
 * gets no key. The provider's base URL goes with the key, so a key made for
 * another host is not sent to the vendor.
 */
function ambientKeyNames(definition: AgentCliDefinition, model: unknown, routeKey: string | undefined): string[] {
  const byProvider = definition.models?.env ?? {}
  const single = definition.provider !== undefined && Object.keys(byProvider).length <= 1
  const provider = providerOf(definition, typeof model === "string" && model !== "" ? model : undefined)
  const own =
    routeKey && Object.values(byProvider).includes(routeKey) ? routeKey
    : provider !== undefined && Object.hasOwn(byProvider, provider) ? byProvider[provider]
    : undefined
  const keys = single ? (definition.auth?.state?.env ?? []) : own === undefined ? [] : [own]
  const urls = keys.flatMap(k => /^(.+)_(?:API_KEY|AUTH_TOKEN)$/.exec(k)?.[1] ?? []).map(vendor => `${vendor}_BASE_URL`)
  return [...keys, ...urls]
}

/**
 * Who serves the model. The CLI's own menu says it, and is asked first: the id
 * alone can name the model's maker (`z-ai/...`, served by OpenRouter) or spell
 * the provider in another way (`moonshotai/...`). For an id that is not in the
 * menu, its prefix, when the CLI knows it; else the CLI's own provider.
 */
function providerOf(definition: AgentCliDefinition, model: string | undefined): string | undefined {
  const id = model ?? (definition.provider === undefined ? definition.models?.default : undefined)
  if (id === undefined) return definition.provider
  const menu = (definition.models?.allowed ?? []).flatMap(m => (typeof m === "string" || !m.provider ? [] : [{ id: m.id, provider: m.provider }]))
  // The launch drops the `@route` a menu entry may end with.
  const listed = menu.find(m => m.id === id) ?? menu.find(m => m.id.startsWith(`${id}@`))
  if (listed) return listed.provider
  const prefix = /^([^/:]+)[/:]/.exec(id)?.[1]
  if (prefix !== undefined && Object.hasOwn(definition.models?.env ?? {}, prefix)) return prefix
  if (definition.provider !== undefined) return definition.provider
  // A name without a prefix runs on the provider of the CLI's default model.
  const fallback = definition.models?.default
  return prefix === undefined && fallback !== undefined && fallback !== id ? providerOf(definition, fallback) : undefined
}
