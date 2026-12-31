import { modelProvider } from "./model-provider.js"
import type { AgentCliDefinition } from "./types.js"

/**
 * The key a CLI finds by itself in the host's environment when no account was
 * chosen: its provider's, never another one's. A provider the CLI does not know
 * gets no key. The provider's base URL goes with the key, so a key made for
 * another host is not sent to the vendor.
 */
export function ambientKeyNames(definition: AgentCliDefinition, model: unknown, routeKey: string | undefined): string[] {
  const byProvider = definition.models?.env ?? {}
  const provider = modelProvider(definition, typeof model === "string" ? model : undefined)
  // A CLI made for one provider may read its key under several names. A model of
  // its menu served by another one (a gateway) gets none of them.
  const single = definition.provider !== undefined && provider === definition.provider && Object.keys(byProvider).length <= 1
  const own =
    routeKey && Object.values(byProvider).includes(routeKey) ? routeKey
    : provider !== undefined && Object.hasOwn(byProvider, provider) ? byProvider[provider]
    : undefined
  // A key filed under the CLI's own name is a second name for its own provider's key.
  const alias = provider !== undefined && provider === definition.provider && Object.hasOwn(byProvider, definition.id) ? byProvider[definition.id] : undefined
  const keys = single ? (definition.auth?.state?.env ?? []) : [...new Set([own, alias].filter(k => k !== undefined))]
  const urls = keys.flatMap(k => /^(.+)_(?:API_KEY|AUTH_TOKEN)$/.exec(k)?.[1] ?? []).map(vendor => `${vendor}_BASE_URL`)
  return [...keys, ...urls]
}
