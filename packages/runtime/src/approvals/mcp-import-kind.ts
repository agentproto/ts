/**
 * The approval kind of a proposed MCP import (`mcp/consent/propose.ts`). It is reserved: its card is
 * sent as written, so a request of this kind opens only with a mark that daemon code mints. The approval
 * tool and `POST /approvals` cannot carry one: no JSON value is an instance of a class of this module.
 */

import { ApprovalError } from "./types.js"

export const MCP_IMPORT_KIND = "mcp-import"

const minted = new WeakSet<object>()

class McpImportMarkImpl {
  constructor() {
    minted.add(this)
    Object.freeze(this)
  }
}

export type McpImportMark = McpImportMarkImpl

export const mintMcpImportMark = (): McpImportMark => new McpImportMarkImpl()

export function assertMayOpenMcpImport(input: { kind: string; mcpImportMark?: McpImportMark }): void {
  if (input.kind === MCP_IMPORT_KIND && !(input.mcpImportMark !== undefined && minted.has(input.mcpImportMark))) {
    throw new ApprovalError("field_not_allowed", `the kind "${MCP_IMPORT_KIND}" is reserved to the daemon`)
  }
}
