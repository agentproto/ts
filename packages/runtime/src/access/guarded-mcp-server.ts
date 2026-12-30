/**
 * The daemon's `createMcpServer`: the package's, with the protected files closed
 * to its spec verbs, which write at any path their caller gives.
 */

import { createMcpServer as createSpecServer, type CreateMcpServerOptions, type CreateMcpServerResult } from "@agentproto/mcp-server"
import { refuseProtectedPath } from "./protected-files.js"

export { registerEventsMethods } from "@agentproto/mcp-server"

export function createMcpServer(opts: CreateMcpServerOptions): Promise<CreateMcpServerResult> {
  return createSpecServer({ ...opts, assertWritable: (path, how) => refuseProtectedPath(path, { subtree: how.removes }) })
}
