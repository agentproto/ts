import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `agent-tools.ts` (harness_list, harness_models, harness_capabilities,
 * harness_install and their deprecated adapter_* twins), `harness-alias.ts`,
 * `docs/cli/verbs/harness.md`, `concepts/harnesses.md` and `models.md` (CLI).
 */
export const harnessToolDoc = defineToolFamilyDoc({
  family: "harness",
  title: "Harnesses: the agent CLIs this host can drive",
  summary:
    "List the installed agent CLIs (harnesses), read the models and live capabilities of one, and install a missing one. The `adapter_*` names are deprecated twins.",
  whenToUse: [
    "See which agent CLIs are installed and ready before spawning, and what each one's modes are.",
    "List the models one harness declares, or what it can do with the credentials on this machine.",
    "Install a harness that `harness_list` reports as not ready.",
  ],
  workflow: [
    "Call `harness_list` and read each row's `slug` and `status`.",
    "For a harness that is not ready, call `harness_install` with its `slug` and read `ok` and `message`.",
    "Call `harness_models` with `harness` for its model ids, or `harness_capabilities` for credentials and routing.",
    "Spawn with the `slug` as the harness of `agent_start`.",
  ],
  cliCommands: [
    {
      verb: "adapters",
      command: "agentproto adapters list --json",
      note: "Lists enabled adapters; `adapters install|enable|disable` change what is enabled. Not a twin of `harness_install`.",
    },
    {
      verb: "harness",
      command: "agentproto harness outdated --json",
      note: "Freshness report; `harness check <slug>` probes one over ACP and `harness upgrade` updates. No MCP tool.",
    },
    {
      verb: "models",
      command: "agentproto models claude-code --json",
      note: "Models of one adapter, with a runnable flag.",
    },
  ],
  seeAlso: ["catalog", "presets", "auth-profile", "ap-adapters"],
  tools: {
    harness_list: {
      effect: "read",
      examples: [
        {
          label: "All installed harnesses (compact)",
          args: {},
          outcome: "Returns `{ harnesses, adapters }` (the second repeats the first, deprecated); rows carry `slug`, `name`, `version`, `protocol`, `installed`, `status`, `hint`, `hintCode` (only for a billing or import-failure hint), `hintCommands` (`{ apiKey, subscription }`, only with `billing-credential-missing`), `traits` (the pieces of a static catalog hint), `modes`, `modelCount`.",
        },
        {
          label: "One harness in full detail",
          args: { harness: "claude-code", full: true },
          outcome: "Returns that harness's complete manifest projection, including model details.",
        },
      ],
      returns: "`harnesses[].slug` and `status`.",
      pitfalls: [
        "Full rows can be hundreds of KB: scope with `harness` and page with `limit` (at most 200) and `cursor`.",
        "Naming both `harness` and its deprecated alias `adapter` with different values is an error.",
        "It needs an adapter lister wired into the daemon; otherwise it returns an error saying it is not enabled.",
      ],
    },
    harness_models: {
      effect: "read",
      examples: [
        {
          label: "First page of one harness's models",
          args: { harness: "opencode", limit: 100 },
          outcome: "Returns `{ items, nextCursor }` pages of `{ id, provider?, mode? }`.",
        },
      ],
      returns: "`models[].id` as the model argument of a spawn.",
      pitfalls: [
        "`harness` is required in practice even though the schema marks it optional; an unknown slug is an error.",
        "Prefer it to `harness_list` with `full: true` when only one harness's models are needed: the full manifest can exceed the result cap.",
      ],
    },
    harness_capabilities: {
      effect: "read",
      examples: [
        {
          label: "What one harness can do here",
          args: { harness: "claude-code" },
          outcome: "Returns `{ capabilities }`: where its credentials live, which billing providers it reaches (and whether a credential is present, never its value), how it reports models and how model and posture are applied.",
        },
        {
          label: "Every installed harness",
          args: {},
          outcome: "Returns `capabilities` for each installed harness.",
        },
      ],
      returns: "`capabilities[]`, one entry per harness.",
      pitfalls: [
        "Pass one harness identifier: `harness`, or its deprecated alias `adapter` (which adds a warning). Naming both with different values is an error.",
        "Without a live discovery for a harness it falls back to a manifest-only projection.",
      ],
    },
    harness_install: {
      effect: "external",
      examples: [
        {
          label: "Install a harness that is not ready",
          args: { slug: "qwen-code" },
          outcome: "Returns the outcome (`ok`, `message`) plus the harness's re-read status.",
        },
      ],
      returns: "`ok`, `message` and the refreshed status.",
      pitfalls: [
        "It runs a global package install (or the workspace install pipeline) on the daemon's host.",
        "An ordinary failure comes back as `ok: false` with a `message`, not as a tool error: read the result.",
        "Not available to a session of an app.",
      ],
    },
    adapter_list: {
      effect: "read",
      examples: [
        {
          label: "Deprecated spelling of `harness_list`",
          args: { adapter: "claude-code" },
          outcome: "Returns `{ adapters, warnings }` for that one entry.",
        },
      ],
      returns: "`adapters[]`, same rows as `harness_list`.",
      pitfalls: [
        "Deprecated: use `harness_list`. This name is removed in the next major of `@agentproto/runtime`, and each call adds a dated warning.",
      ],
    },
    adapter_models: {
      effect: "read",
      examples: [
        {
          label: "Deprecated spelling of `harness_models`",
          args: { adapter: "opencode", limit: 50 },
          outcome: "Returns `{ items, nextCursor, warnings }`.",
        },
      ],
      returns: "`models[].id`.",
      pitfalls: ["Deprecated: use `harness_models` with `harness`. `adapter` is required here."],
    },
    adapter_install: {
      effect: "external",
      examples: [
        {
          label: "Deprecated spelling of `harness_install`",
          args: { slug: "qwen-code" },
          outcome: "Same result as `harness_install`, plus a `warnings` entry.",
        },
      ],
      returns: "`ok`, `message`, `warnings`.",
      pitfalls: ["Deprecated: use `harness_install`; it runs the same install on the daemon's host.", "Not available to a session of an app."],
    },
  },
})
