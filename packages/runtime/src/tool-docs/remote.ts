import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `remote-tools.ts`, `remote-controller.ts` (enable, disable, status
 * results), `docs/cli/verbs/remote.md` (CLI).
 */
export const remoteToolDoc = defineToolFamilyDoc({
  family: "remote",
  title: "Remote: publish this daemon to the internet",
  summary:
    "Open one Cloudflare quick tunnel to the daemon's own MCP endpoint behind a bearer token (or to another local port), check it, and close it.",
  whenToUse: [
    "Let a remote MCP client reach this daemon.",
    "Tunnel another local service for a moment and take it down afterwards.",
  ],
  workflow: [
    "`remote_status` to see whether a tunnel is already up.",
    "`remote_enable` returns the public URL and, for the gateway, the bearer token ONCE; store it.",
    "To rotate the token, `remote_disable` then `remote_enable` again.",
  ],
  cliCommands: [
    {
      verb: "remote",
      command: "agentproto remote enable --qr",
      note: "Same as `remote_enable`; `remote status` and `remote disable` map to the other two tools. `--qr` prints a phone link, which pairing (`pair_offer`) replaces.",
    },
  ],
  seeAlso: ["tunnels", "pairing"],
  tools: {
    remote_enable: {
      effect: "external",
      examples: [
        {
          label: "Publish the gateway behind a bearer token",
          args: {},
          outcome:
            "Returns `publicUrl`, `bearerToken`, `mcpEndpoint` (the public URL plus `/mcp`) and `mcpConfigSnippet`, a paste-ready `.mcp.json` entry. The token is shown only now.",
        },
        {
          label: "Tunnel a different local service",
          args: { targetPort: 5173, targetHost: "127.0.0.1" },
          outcome: "Returns `publicUrl` with `exposesGateway: false` and a `warning`: the daemon gates nothing on this URL.",
        },
      ],
      returns: "`publicUrl`, `bearerToken` and `mcpConfigSnippet` (gateway mode only), `exposesGateway`, `warning` (passthrough, or a URL not answering yet: it can take a few minutes).",
      pitfalls: [
        "Calling it while a tunnel is up is an error: only the token hash is kept, so rotating means `remote_disable` first.",
        "With `targetPort` set to another service, bearer auth is OFF and anyone with the URL reaches that service. Run `remote_disable` when done.",
        "Phones pair end to end with `pair_offer`. With the host app link policy enabled, a phone link request returns pairing instructions in `phoneLinkRefusal`. With it disabled, `phoneLink: true` adds a `phoneUrl` with the bearer in the URL fragment, and Cloudflare can read that traffic.",
        "Only the `quick` provider (an ephemeral URL) exists.",
        "Not available to a session of an app.",
      ],
      humanGate: {
        when: "in gateway mode (no `targetPort`)",
        action:
          "The daemon asks nobody to confirm the exposure (the tool is gated only by the /mcp credential). The one-time `bearerToken` is shown once: the person who sets up the remote client must paste `mcpConfigSnippet` into it and store the token, or run `remote_disable` then `remote_enable` again to get a new one.",
      },
    },
    remote_disable: {
      effect: "write",
      examples: [
        {
          label: "Close the tunnel",
          args: {},
          outcome: "Returns `{ disabled: true }`; bearer auth falls back to loopback only. `{ disabled: false }` when nothing was active.",
        },
      ],
      returns: "`disabled`.",
    },
    remote_status: {
      effect: "read",
      examples: [
        {
          label: "Check the tunnel",
          args: {},
          outcome: "Returns `{ enabled, provider, publicUrl, pid, createdAt, target, exposesGateway, lastError }`, or `{ enabled: false, lastError }`.",
        },
      ],
      returns: "`enabled`, `publicUrl`, `exposesGateway`, `lastError`, and `pending: true` while the URL has not answered yet (if it never does, `enabled` turns false with `lastError`). The token is never returned.",
    },
  },
})
