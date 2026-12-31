/**
 * Compatibility facade for MCP discovery. The implementation lives in
 * `./discovery/` as a source registry over agent-program and editor configs.
 */
export { discoverMcps } from "./discovery/index.js"
export type { DiscoveredMcp, DiscoverMcpsOptions } from "./discovery/index.js"
export { parseMcpServerEntry } from "./discovery/index.js"
