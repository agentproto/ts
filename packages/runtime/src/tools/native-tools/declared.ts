/**
 * An agent card's `metadata.agentproto.nativeTools`: the harness's own
 * built-in tools are limited. `none` gives the agent none of them; `web-search`
 * keeps only web search (and refuses on a harness that cannot do that for sure).
 * It sits under `metadata`, where AIP-42 puts the settings of one host.
 */
import type { AgentHandle } from "@agentproto/agent"

export type NativeToolsMode = "none" | "web-search"

export const AGENT_NATIVE_TOOLS_INVALID = "agent_native_tools_invalid"

/** The card asks for something this daemon does not know. Never read as "no restriction". */
export class NativeToolsDeclarationError extends Error {
  readonly code = AGENT_NATIVE_TOOLS_INVALID
  constructor(message: string) {
    super(message)
    this.name = "NativeToolsDeclarationError"
  }
}

const field = (v: unknown, key: string): unknown =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.hasOwn(v, key) ? (v as Record<string, unknown>)[key] : undefined

/**
 * What the card declares. `toolsDeclared`: it has a `tools` key. Without one
 * the agent is offered every daemon tool, the ones that run commands included,
 * so `none` or `web-search` would promise something it does not hold: refused.
 */
export function declaredNativeTools(handle: Pick<AgentHandle, "id" | "metadata">, toolsDeclared: boolean): NativeToolsMode | undefined {
  const value = field(field(handle.metadata, "agentproto"), "nativeTools")
  if (value === undefined) return undefined
  if (value !== "none" && value !== "web-search") {
    throw new NativeToolsDeclarationError(
      `agent "${handle.id}": metadata.agentproto.nativeTools must be "none" or "web-search" (or be left out), not ${JSON.stringify(value)}.`,
    )
  }
  if (!toolsDeclared) {
    throw new NativeToolsDeclarationError(
      `agent "${handle.id}": metadata.agentproto.nativeTools: ${value} needs a \`tools\` list in the same AGENT.md, naming the only tools the agent has. ` +
        "An empty list (`tools: []`) gives it none.",
    )
  }
  return value
}
