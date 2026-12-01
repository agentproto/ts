import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `browser-tools.ts` (list_browsers), `browser-proxy.ts` (relay and
 * deprecation prefix).
 */
export const browserInstancesToolDoc = defineToolFamilyDoc({
  family: "browser-instances",
  title: "Browser instances",
  summary: "List the browser instances the external browser server can drive (deprecated relay).",
  whenToUse: [
    "Check which browser instances exist before pointing a browser tool at one with `instance`.",
    "Confirm the browser server is reachable from the daemon.",
  ],
  workflow: [
    "Call `list_browsers` and read the instance ids it returns.",
    "Pass one as `instance` to the browser tools, or call the browser server's own `browser_list_instances` directly.",
  ],
  cliCommands: [
    {
      verb: "browser",
      command: "agentproto browser --help",
      note: "Browser setup and commands on the CLI. The CLI verb has no MCP counterpart; `list_browsers` is a separate relay to the browser server.",
    },
  ],
  seeAlso: ["ap-import-mcp"],
  tools: {
    list_browsers: {
      effect: "read",
      examples: [
        {
          label: "List instances",
          args: {},
          outcome: "Returns the browser server's own answer to `browser_list_instances`.",
        },
      ],
      returns: "The instances reported by the browser server.",
      pitfalls: [
        "Deprecated relay: it forwards to the server named by `defaults.browser.proxyImport`; prefer that server's own `browser_list_instances`.",
        "`onlyAlive` and `instance` are accepted but dropped (reported in `notes`): the server lists instances, not sessions.",
        "It is absent when `defaults.browser.builtin` is `off`.",
      ],
    },
  },
})
