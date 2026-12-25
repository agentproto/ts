import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `llm-endpoint-tools.ts` (every tool), `llm-endpoint-links-store.ts`
 * (canonical upstreams).
 */
export const llmEndpointToolDoc = defineToolFamilyDoc({
  family: "llm-endpoint",
  title: "LLM endpoint: the local inference proxy sidecar",
  summary:
    "Start, stop and inspect the inference-endpoint proxy the daemon supervises, and link each of its upstreams to an auth profile.",
  whenToUse: [
    "Run the OpenAI-compatible proxy on this machine without starting it by hand.",
    "Make an upstream authenticate from a named auth profile instead of a bare environment key.",
  ],
  workflow: [
    "`llm_endpoint_status` to see whether it runs and is healthy.",
    "`llm_endpoint_list_links` shows each upstream, its linked profile and the eligible profiles; `llm_endpoint_set_upstream_link` links one.",
    "`llm_endpoint_start` (after `llm_endpoint_stop` when links changed), because links are read only when the proxy is spawned.",
  ],
  cliCommands: [],
  seeAlso: ["agentproto-llm-endpoint"],
  tools: {
    llm_endpoint_start: {
      effect: "external",
      examples: [
        {
          label: "Start on the default port",
          args: {},
          outcome: "Spawns the proxy (port 18090 unless `LLM_ENDPOINT_PORT` is set) and returns `{ pid, port, baseUrl, status, startedAt }` once ready.",
        },
        {
          label: "Start behind an access token",
          args: { port: 18091, accessTokens: "<token>" },
          outcome: "The proxy requires that bearer token on inbound requests.",
        },
      ],
      returns: "`baseUrl` and `port` to point clients at, `pid`, `status`.",
      pitfalls: [
        "Idempotent: when the proxy is already running and healthy, the existing descriptor is returned and nothing is respawned, so new `port`, `accessTokens` or `env` are not applied. Stop first.",
        "Without `accessTokens` the proxy is open; it also carries the stored provider keys, so bind it only where that is acceptable.",
        "Explicit `env` wins over the injected provider keys and the port default.",
        "Not available to a session of an app.",
      ],
    },
    llm_endpoint_stop: {
      effect: "write",
      examples: [
        { label: "Stop the proxy", args: {}, outcome: "Returns `{ ok }` after SIGTERM to the child; idempotent when it is not running." },
      ],
      returns: "`ok`.",
    },
    llm_endpoint_status: {
      effect: "read",
      examples: [
        {
          label: "Probe it",
          args: {},
          outcome: "Returns `{ running, pid, port, baseUrl, healthy, startedAt }`; `healthy` comes from a live `GET /v1/models`.",
        },
      ],
      returns: "`running`, `healthy`, `baseUrl`.",
    },
    llm_endpoint_list_links: {
      effect: "read",
      examples: [
        {
          label: "Links and eligible profiles",
          args: {},
          outcome: "Returns `{ links, upstreams }`: `links` maps provider to profile id; each upstream row has `provider`, `linkedProfile` and `eligible` ({ id, label, method, endpoint }).",
        },
        {
          label: "Paged, full profile metadata",
          args: { full: true, limit: 5 },
          outcome: "Pages the rows with the whole non-secret profile metadata. Never a secret.",
        },
      ],
      returns: "Upstream names to pass as `provider` and eligible profile ids to pass as `profileId`.",
      pitfalls: [
        "It reports the persisted link; a running proxy may lag until restarted.",
        "A profile is eligible when its endpoint equals the upstream, it is not disabled, and its method fits (`oauth-bearer` only for `anthropic`).",
      ],
    },
    llm_endpoint_set_upstream_link: {
      effect: "write",
      examples: [
        {
          label: "Link an upstream to an auth profile",
          args: { provider: "anthropic", profileId: "team-primary" },
          outcome: "Persists the link and returns `{ ok: true, applied: false, restartRequired }`.",
        },
        {
          label: "Clear the link",
          args: { provider: "anthropic", profileId: null },
          outcome: "Reverts that upstream to its environment key; `cleared` says whether a link existed.",
        },
      ],
      returns: "`restartRequired` (true when the proxy is running), `applied` (always false).",
      pitfalls: [
        "It never restarts the proxy: the link is injected as an environment variable only at spawn.",
        "The profile id is not checked for existence; a dangling link gives a 401 at request time.",
        "`provider` must be a canonical upstream, and an account slot ref is refused: pass a real profile id from `auth_profile_list`.",
      ],
    },
  },
})
