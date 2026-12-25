/**
 * An agent card's `metadata.agentproto.nativeTools: none`: the agent has none
 * of the harness's own built-in tools, only the daemon tools it lists. It sits
 * under `metadata`, where AIP-42 puts the settings of one host.
 */
import type { AgentHandle } from "@agentproto/agent"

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
 * so `none` would promise something it does not hold: refused.
 */
export function declaredNativeTools(handle: Pick<AgentHandle, "id" | "metadata">, toolsDeclared: boolean): "none" | undefined {
  const value = field(field(handle.metadata, "agentproto"), "nativeTools")
  if (value === undefined) return undefined
  if (value !== "none") {
    throw new NativeToolsDeclarationError(
      `agent "${handle.id}": metadata.agentproto.nativeTools must be "none" (or be left out), not ${JSON.stringify(value)}.`,
    )
  }
  if (!toolsDeclared) {
    throw new NativeToolsDeclarationError(
      `agent "${handle.id}": metadata.agentproto.nativeTools: none needs a \`tools\` list in the same AGENT.md, naming the only tools the agent has. ` +
        "An empty list (`tools: []`) gives it none.",
    )
  }
  return "none"
}
