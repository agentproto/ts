/** Who serves a model, for one CLI. Used to pick, or to ask for, the one key a session needs. */
import type { AgentCliDefinition } from "./types.js"

/**
 * The CLI's own menu is asked first: the id alone can name the model's maker
 * (`z-ai/...`, served by OpenRouter) or spell the provider in another way
 * (`moonshotai/...`). For an id that is not in the menu, its prefix, when the
 * CLI knows it; else the CLI's own provider. A name without a prefix runs on
 * the provider of the CLI's default model. Undefined for a provider the CLI
 * does not know, a local one for example.
 */
export function modelProvider(definition: AgentCliDefinition, model: string | undefined): string | undefined {
  const id = model || (definition.provider === undefined ? definition.models?.default : undefined)
  if (id === undefined) return definition.provider
  const menu = (definition.models?.allowed ?? []).flatMap(m => (typeof m === "string" || !m.provider ? [] : [{ id: m.id, provider: m.provider }]))
  // The launch drops the `@route` a menu entry may end with.
  const listed = menu.find(m => m.id === id) ?? menu.find(m => m.id.startsWith(`${id}@`))
  if (listed) return listed.provider
  const prefix = /^([^/:]+)[/:]/.exec(id)?.[1]
  if (prefix !== undefined && Object.hasOwn(definition.models?.env ?? {}, prefix)) return prefix
  if (definition.provider !== undefined) return definition.provider
  const fallback = definition.models?.default
  return prefix === undefined && fallback !== undefined && fallback !== id ? modelProvider(definition, fallback) : undefined
}
