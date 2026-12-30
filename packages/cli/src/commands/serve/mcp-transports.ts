/**
 * Projection of a harness manifest's `capabilities.mcpTransports` onto the
 * flat handle the runtime's `AgentAdapterResolver` returns. Moved out of
 * `../serve.ts` so the empty-array semantics are unit-testable: absent means
 * "no transport restriction declared", while an explicit `[]` means the
 * harness accepts NO MCP transport — so the property is projected whenever it
 * is defined, never dropped for being empty.
 */
import type { AgentCliCapabilities } from "@agentproto/harness"

export function projectMcpTransports(
  capabilities: AgentCliCapabilities | undefined,
): { mcpTransports?: ("stdio" | "http" | "sse")[] } {
  return capabilities?.mcpTransports !== undefined
    ? { mcpTransports: [...capabilities.mcpTransports] }
    : {}
}
