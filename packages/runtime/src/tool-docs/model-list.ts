import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `model-list-tools.ts` and `model-list-store.ts` (model lists),
 * `model-roles-tools.ts` and `model-roles.ts` (model roles),
 * `docs/cli/verbs/config.md` (CLI).
 */
export const modelListToolDoc = defineToolFamilyDoc({
  family: "model-list",
  title: "Model lists and roles",
  summary:
    "Define named model lists from selectors and pins, resolve them to ordered model ids, and see which model each review or judge role resolves to and why.",
  whenToUse: [
    "Group models by price, context window, provider or explicit id, to use as a rotation target.",
    "Check what a saved list actually contains right now.",
    "Find out which model a review or judge role will use, and which config layer set it.",
  ],
  workflow: [
    "Call `model_list_list` to see the saved lists, including the built-in seeds.",
    "Save a list with `model_list_save`; it is checked against the other lists before it is written.",
    "Call `model_list_resolve` to read the ordered ids and the `via` reason for each.",
    "Call `model_roles` to see role to model resolution; change a daemon-level value with `config_set` on `models.<role>`.",
  ],
  cliCommands: [
    {
      verb: "config",
      command: "agentproto config get models",
      note: "Reads the daemon `models` layer that `model_roles` reports as `daemon`.",
    },
  ],
  seeAlso: ["catalog", "config", "auth-profile"],
  tools: {
    model_list_list: {
      effect: "read",
      examples: [
        {
          label: "Every saved list",
          args: {},
          outcome: "Returns `{ lists }`, including the seeds `zero-cost` and `default-rotation`.",
        },
      ],
      returns: "`lists[].id`, taken by `model_list_resolve` and `model_list_delete`.",
      pitfalls: [
        "Seed lists are added again whenever the file loads, and `zero-cost` is always restored to its built-in definition: it is an entitlement boundary, not user data.",
      ],
    },
    model_list_save: {
      effect: "write",
      examples: [
        {
          label: "Cheap models with a large context",
          args: {
            id: "cheap-long",
            label: "Cheap, long context",
            include: [{ kind: "price", maxInPer1M: 1, maxOutPer1M: 4 }, { kind: "context", min: 200000 }],
            exclude: [{ kind: "provider", value: "example-vendor" }],
            order: "cheapest",
          },
          outcome: "Returns `{ list }` as stored.",
        },
        {
          label: "A fixed rotation of pinned ids",
          args: { id: "night-rotation", ids: ["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"], rotation: "round-robin" },
          outcome: "Returns `{ list }`; `ids` need no catalog entry.",
        },
      ],
      returns: "`list`, the stored definition.",
      pitfalls: [
        "`id` is lowercase kebab-case, at most 63 characters; saving an existing id replaces it.",
        "Selectors in `include` are OR-ed and any `exclude` match wins over `include` and `ids`. Kinds: `model`, `tag`, `provider`, `priceTier` (`low`, `mid`, `high`, `premium`), `kind` (`llm`, `image`, `video`, `audio`), `price`, `context`, `variant`, `list` (nest another list).",
        "An unknown nested list id or a cycle is rejected at save time. `zero-cost` cannot be edited.",
        "`order` is `listed` (default), `cheapest`, `largest-context` or `newest`; `rotation` is `priority`, `round-robin` or `least-recently-limited`.",
      ],
    },
    model_list_resolve: {
      effect: "read",
      examples: [
        {
          label: "Expand a list",
          args: { id: "cheap-long" },
          outcome: "Returns `{ models }`: de-duplicated ids in order, each with `via` naming the selector or `ids` that matched.",
        },
      ],
      returns: "`models[].id` and `via`.",
      pitfalls: ["An unknown list id or a cycle is an error."],
    },
    model_list_delete: {
      effect: "write",
      examples: [
        {
          label: "Remove a list",
          args: { id: "cheap-long" },
          outcome: "Returns `{ deleted: true }`, or `{ deleted: false }` when it does not exist.",
        },
      ],
      returns: "`deleted`.",
      pitfalls: ["Seed lists come back on the next load, and `zero-cost` is protected from edits."],
    },
    model_roles: {
      effect: "read",
      examples: [
        {
          label: "Two roles, with a workflow override",
          args: { roles: ["review.small", "judge.session"], inputs: { "review.small": "claude-haiku-5-5" } },
          outcome: "Returns `roles` (each with `role`, `model`, `source`), flat `models`, `adapters`, `profiles` and `routes` maps, `presets` and `precedence`.",
        },
        {
          label: "Preview a preset for one call",
          args: { preset: "sonnet", repoRoot: "/path/to/repo" },
          outcome: "Returns the roles as they resolve with that preset, using that repo's `agentproto.json` `models` as the workspace layer.",
        },
      ],
      returns: "`models` (role to model) and `roles[].source`.",
      pitfalls: [
        "Precedence, highest first: `input`, `workspace`, `daemon`, `preset`, `default`. A role no layer knows is omitted.",
        "An unknown `preset` is an error that lists the known ones. The `preset` argument applies to this call only; the persistent one is the daemon `modelRolePreset`.",
        "`repoRoot` wins over `workspaceSlug`; with neither, the active workspace is used.",
      ],
    },
  },
})
