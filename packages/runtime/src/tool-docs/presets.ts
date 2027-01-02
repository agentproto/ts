import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `harness-preset-tools.ts` and `harness-preset-store.ts` (harness
 * presets), `user-preset-tools.ts` and `user-presets.ts` (user presets),
 * `docs/cli/verbs/preset.md` (CLI).
 */
export const presetsToolDoc = defineToolFamilyDoc({
  family: "presets",
  title: "Presets: default billing per harness and saved spawn favorites",
  summary:
    "Pin which auth profile and model a harness uses by default, and save reusable spawn configurations (favorites) that `agent_start` can apply by id.",
  whenToUse: [
    "Make a harness always bill through a given profile and model unless the caller says otherwise.",
    "Save a spawn configuration (harness, model, posture, folder, skills) under a name and reuse it.",
    "Check which layer produced each setting of a spawn before running it.",
  ],
  workflow: [
    "Create the profile first (`auth_profile_create`), then bind it with `harness_preset_create` and, if needed, `harness_preset_set_default`.",
    "Check with `harness_preset_list`: `profileDisabled` or `profileMissing` means a spawn through it cannot bill.",
    "Save a favorite with `user_preset_save`, then read `user_preset_resolve` to see each axis and the layer it came from.",
    "Spawn with `agent_start` and `presetId` set to the favorite's id.",
  ],
  cliCommands: [
    {
      verb: "preset",
      command: "agentproto preset resolve fast-deepseek --harness hermes",
      note: "Twin of `user_preset_resolve`; `preset list|show|add|delete` map to the other user-preset tools.",
    },
  ],
  seeAlso: ["auth-profile", "harness", "model-list", "ap-models-auth"],
  tools: {
    harness_preset_list: {
      effect: "read",
      examples: [
        {
          label: "All harness presets",
          args: {},
          outcome: "Returns `{ presets }` with `id`, `harnessSlug`, `name`, `profileRef`, `defaultModel`, `isDefault`, `profileDisabled`.",
        },
        {
          label: "One harness",
          args: { harnessSlug: "hermes" },
          outcome: "Returns only that harness's presets.",
        },
      ],
      returns: "`presets[].id` and `isDefault`.",
      pitfalls: [
        "`profileDisabled` is true for a disabled or missing profile and for an account slot that no longer resolves; `profileMissing` is true only when no profile exists.",
        "A preset with no `profileRef` bills on the harness's own login and is never flagged.",
      ],
    },
    harness_preset_create: {
      effect: "write",
      examples: [
        {
          label: "Bind a harness to a profile and model, as default",
          args: { id: "hm-cheap", harnessSlug: "hermes", name: "Cheap", profileRef: "team-primary", defaultModel: "z-ai/glm-5.2", isDefault: true },
          outcome: "Returns `{ preset }`; any previous default for `hermes` is demoted.",
        },
        {
          label: "A harness that uses its own login",
          args: { id: "claude-own-login", harnessSlug: "claude-code", name: "Own login" },
          outcome: "Returns `{ preset }` with no profile: a spawn then passes no `access`.",
        },
      ],
      returns: "`preset.id`.",
      pitfalls: [
        "An existing `id` is replaced.",
        "`profileRef` must be an existing, enabled profile (or `slot:<name>`), and `defaultModel` must be one the profile's allowlist serves; otherwise the call is rejected.",
        "`isDefault` defaults to false; at most one preset per harness is the default.",
        "An entry the daemon cannot read is kept in the file and skipped. A file it cannot read at all is never rewritten: writes are rejected and a copy is left next to it.",
      ],
    },
    harness_preset_set_default: {
      effect: "write",
      examples: [
        {
          label: "Make an existing preset the default",
          args: { harnessSlug: "hermes", presetId: "hm-cheap" },
          outcome: "Returns `{ preset }`; the other presets for `hermes` are demoted.",
        },
      ],
      returns: "`preset`.",
      pitfalls: ["It rejects an unknown preset id, or a `harnessSlug` that differs from the preset's own."],
    },
    harness_preset_delete: {
      effect: "write",
      examples: [
        {
          label: "Remove a harness preset",
          args: { id: "hm-cheap" },
          outcome: "Returns `{ deleted: true }`, or `{ deleted: false }` when absent.",
        },
      ],
      returns: "`deleted`.",
      pitfalls: ["Deleting the default leaves the harness with no default; set another one if spawns rely on it."],
    },
    user_preset_list: {
      effect: "read",
      examples: [
        {
          label: "Saved favorites",
          args: {},
          outcome: "Returns `{ presets }`, each with its axes and `lastUsedAt`.",
        },
        {
          label: "Also suggest candidates from recent sessions",
          args: { includeRecent: true },
          outcome: "Adds `recent`: up to 5 distinct recent spawn configurations (harness, model, profileRef, cwd), each marked `recent: true`.",
        },
      ],
      returns: "`presets[].id`, accepted as `presetId` by `agent_start`.",
      pitfalls: [
        "`recent` entries are not saved: pass the one you like to `user_preset_save`.",
        "It is not paginated.",
      ],
    },
    user_preset_save: {
      effect: "write",
      examples: [
        {
          label: "A favorite pinned to a folder",
          args: {
            id: "fast-deepseek",
            label: "Fast DeepSeek",
            harness: "hermes",
            model: "deepseek/deepseek-chat",
            effort: "low",
            cwd: "/path/to/repo",
            skills: ["ap-models-auth"],
          },
          outcome: "Returns `{ preset }` as stored.",
        },
        {
          label: "Extend another favorite and be the default of a harness",
          args: { id: "hermes-default", label: "Hermes default", extends: ["fast-deepseek"], defaultFor: "hermes" },
          outcome: "Returns `{ preset }`; its settings apply after those of `fast-deepseek`.",
        },
      ],
      returns: "`preset`.",
      pitfalls: [
        "`id` is lowercase kebab-case; saving an existing id replaces it but keeps its `lastUsedAt` unless you set one.",
        "Saving replaces the whole preset: re-saving without `note`/`notedAt` removes them. `note` is free text, `notedAt` an ISO 8601 date or datetime.",
        "A missing `extends` target, a cycle, or a second preset with the same `defaultFor` is rejected.",
        "`adapter` is a deprecated alias of `harness`; the flat fields win over the nested `config` form.",
        "Explicit fields on the spawn call always win over the preset's.",
      ],
    },
    user_preset_resolve: {
      effect: "read",
      examples: [
        {
          label: "See where each setting comes from",
          args: { id: "fast-deepseek" },
          outcome: "Returns the effective config and, per axis, the layer that produced it (manifest, host, definition, harness-preset, `preset:<id>`, `preset-default:<id>`, request).",
        },
        {
          label: "Resolve for another harness",
          args: { id: "fast-deepseek", harness: "claude-code" },
          outcome: "Same, using that harness's default preset as overlay.",
        },
      ],
      returns: "The effective config and the layer of each axis.",
      pitfalls: ["An unknown preset id is an error. It reads only: nothing is spawned or stamped."],
    },
    user_preset_delete: {
      effect: "write",
      examples: [
        {
          label: "Remove a favorite",
          args: { id: "fast-deepseek" },
          outcome: "Returns `{ deleted: true }`, or `{ deleted: false }` when absent.",
        },
      ],
      returns: "`deleted`.",
      pitfalls: ["Refused while another favorite lists it in `extends`: delete or edit that one first."],
    },
  },
})
