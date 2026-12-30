/**
 * The tool restrictions the daemon decided for a session at spawn, recorded on
 * its descriptor (`SessionDescriptor.toolRestrictions`) so they follow the
 * session identity instead of the URL of one MCP mount. Names and a profile
 * only: nothing secret. `deferred` is a loading option, not a restriction, and
 * is deliberately absent.
 */
export interface SessionToolRestrictions {
  /** Tool names the session may never call (the delegation tools for a role that may not delegate). */
  denyTools?: string[]
  /** The only tool names it may call (an agent's declared `tools`); a trailing `*` is a prefix. */
  allowTools?: string[]
  /** Named MCP surface profile(s), see `tools/tool-profiles.ts`. */
  profile?: string
  /** The harness's own built-in tools are limited (`none`, or `web-search` only), see `tools/native-tools/enforce.ts`. */
  native?: "none" | "web-search"
}
