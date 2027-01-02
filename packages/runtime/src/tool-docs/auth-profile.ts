import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `accounts/profile-tools.ts` (list, create, delete, set_enabled,
 * set_models, update, refresh_models, import), `accounts/credential-discovery.ts`
 * (discover), `docs/cli/verbs/auth.md` (CLI).
 */
export const authProfileToolDoc = defineToolFamilyDoc({
  family: "auth-profile",
  title: "Auth profiles: named credentials the daemon owns",
  summary:
    "Create, import, list, curate, enable, disable and delete the named credentials (subscription logins or API keys) that spawns bill through, without ever reading a secret back.",
  whenToUse: [
    "Add an API key or a subscription login as a named profile, or import one already present on this machine.",
    "Check which keys are stored, which profile is disabled, and which models a profile may serve.",
    "Narrow a profile to a few models, set a spend cap, or retire a profile.",
  ],
  workflow: [
    "Call `auth_discover_credentials` to see which logins and keys already exist locally (provenance only).",
    "Import one with `auth_profile_import` (`origin` and `endpoint` from the discovery rows), or add a new one with `auth_profile_create`.",
    "Call `auth_profile_list` to confirm `keyStatus` and the one-way `fingerprint`; the secret is never returned by any tool.",
    "Curate with `auth_profile_set_models` and `auth_profile_set_enabled`, adjust `label` or `costBudget` with `auth_profile_update`, and bind the profile to a harness with `harness_preset_create`.",
  ],
  cliCommands: [
    {
      verb: "auth",
      command: "agentproto auth profile list",
      note: "CLI twin of the profile tools: `create|list|rm|import|set-models|set-enabled|refresh-models` map to the tools of the same name.",
    },
    {
      verb: "auth",
      command: "agentproto auth discover --json",
      note: "Same scan as `auth_discover_credentials`; `--endpoint <e>` narrows it.",
    },
  ],
  seeAlso: ["harness", "catalog", "presets", "ap-models-auth"],
  tools: {
    auth_discover_credentials: {
      effect: "read",
      examples: [
        {
          label: "Scan the usual local credential locations",
          args: {},
          outcome: "Returns `{ credentials, warnings? }`; each credential is `{ endpoint, method, origin, hint }`.",
        },
      ],
      returns: "`credentials[].origin` and `.endpoint`, the two inputs `auth_profile_import` needs.",
      pitfalls: [
        "It reports presence and a locator `hint`, never the secret.",
        "An unreadable or malformed source is skipped and may add a `warnings` entry instead of failing the scan.",
      ],
    },
    auth_profile_list: {
      effect: "read",
      examples: [
        {
          label: "List every profile (compact rows)",
          args: {},
          outcome: "Returns `{ profiles }`; each row has `id`, `endpoint`, `method`, `keyStatus`, and `fingerprint` and `last4` when a secret is stored.",
        },
        {
          label: "One endpoint, full rows, first page of 20",
          args: { endpoint: "anthropic", full: true, limit: 20 },
          outcome: "Returns a page of items including `costBudget`, with `nextCursor` when more remain.",
        },
      ],
      returns: "`profiles[].id` (the `profileRef` other tools take), `keyStatus` and `disabled`.",
      pitfalls: [
        "`keyStatus` is `stored`, `self-refreshing` (source-backed, no secret held) or `unavailable` (the keychain could not be read): `unavailable` is a failure signal, not 'no key'.",
        "Rows are compact by default and drop `costBudget`; pass `full: true` to see it. `limit` is capped at 200.",
      ],
    },
    auth_profile_create: {
      effect: "write",
      examples: [
        {
          label: "Store an API key",
          args: { id: "team-primary", endpoint: "openrouter", method: "api-key", credential: "sk-placeholder", label: "Team key" },
          outcome: "Returns `{ profile }` with a one-way `fingerprint`; the credential goes to the OS keychain.",
        },
        {
          label: "Follow the local Claude Code login, store nothing",
          args: { id: "claude-sub", endpoint: "anthropic", method: "oauth-bearer", source: "claude-code-oauth" },
          outcome: "Returns `{ profile }` that refreshes from the local login at every spawn.",
        },
      ],
      returns: "`profile.id` and `fingerprint`.",
      pitfalls: [
        "Give exactly one of `credential` or `source`; `source` is for `oauth-bearer` only.",
        "A duplicate `id` is rejected, and `subaccount` needs a credential or source as its parent account.",
        "`credential` is input-only: do not repeat it in logs or messages.",
        "A slot that already holds a credential is never replaced silently: the call fails. Pick another `credentialRef`, or pass `overwriteExisting: true` only to replace that credential on purpose.",
        "An entry of `auth-profiles.json` that cannot be read is left out of the list but kept: its `id` stays taken until the file is fixed. A file that cannot be read at all is never rewritten.",
      ],
    },
    auth_profile_import: {
      effect: "write",
      examples: [
        {
          label: "Import a discovered Claude Code login",
          args: { origin: "claude-code", endpoint: "anthropic" },
          outcome: "Returns `{ profile }` with id `claude-code-anthropic` and a self-refreshing source.",
        },
        {
          label: "Import one Codex home under a chosen id",
          args: { origin: "codex", endpoint: "openai", id: "codex-team", codexHome: "~/codex-team" },
          outcome: "Returns `{ profile }` carrying `codexHome`.",
        },
      ],
      returns: "`profile.id`, `origin` and `fingerprint` when a key was copied.",
      pitfalls: [
        "It refuses unless the credential is still discovered right now: re-run `auth_discover_credentials` if it fails.",
        "The method follows the origin: a subscription login is never stored as an API key.",
        "A `hermes-config` key is linked, not copied: the profile stops working if the key leaves the Hermes `config.yaml` (in `$HERMES_HOME` when the daemon has it, else in the default Hermes folder). Only an `env` key is copied into the keychain.",
      ],
    },
    auth_profile_update: {
      effect: "write",
      examples: [
        {
          label: "Rename and cap spend at 20 USD per week for the profile",
          args: { id: "team-primary", label: "Team key (shared)", costBudget: { maxCostUsd: 20, window: "7d", scope: "profile" } },
          outcome: "Returns `{ profile }` (full row, includes `costBudget`).",
        },
        {
          label: "Clear the spend cap",
          args: { id: "team-primary", costBudget: null },
          outcome: "Returns `{ profile }` without a `costBudget`.",
        },
      ],
      returns: "`profile` with the same key identity as `auth_profile_list`.",
      pitfalls: [
        "Each field is tri-state: omit to leave it, `null` to clear it, a value to set it; at least one of `label`, `costBudget`, `codexHome` is required.",
        "It never changes the credential, `disabled` or `models`: use `auth_profile_set_enabled` and `auth_profile_set_models`.",
        "`window` is a rolling spec such as `5h`, `7d` or ISO `P7D`; a label is trimmed, non-blank and at most 200 characters.",
      ],
    },
    auth_profile_set_enabled: {
      effect: "write",
      examples: [
        {
          label: "Disable a profile without deleting it",
          args: { id: "team-primary", enabled: false },
          outcome: "Returns `{ profile }` with `disabled: true`; every model it billed becomes non-runnable.",
        },
        {
          label: "Enable it again",
          args: { id: "team-primary", enabled: true },
          outcome: "Returns `{ profile }` with the flag cleared.",
        },
      ],
      returns: "`profile.disabled` (absent means enabled).",
      pitfalls: [
        "Metadata only: the keychain secret is untouched.",
        "A preset bound to a disabled profile shows `profileDisabled: true` in `harness_preset_list`.",
      ],
    },
    auth_profile_set_models: {
      effect: "write",
      examples: [
        {
          label: "Allow only two models",
          args: { id: "team-primary", mode: "allow", ids: ["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"] },
          outcome: "Returns `{ profile }` with `models` set to that allowlist.",
        },
        {
          label: "Remove the curation",
          args: { id: "team-primary", mode: "all" },
          outcome: "Returns `{ profile }` with the allowlist cleared.",
        },
      ],
      returns: "`profile.models`.",
      pitfalls: [
        "`ids` are catalog `vendor/product` ids or route-qualified refs, and are ignored for `mode: \"all\"`.",
        "An allowlist is a snapshot: later catalog changes are only picked up by `auth_profile_refresh_models`.",
      ],
    },
    auth_profile_refresh_models: {
      effect: "write",
      examples: [
        {
          label: "Re-sync a curated profile with the catalog",
          args: { id: "team-primary" },
          outcome: "Returns `{ profile, added, removed }` listing the id diff.",
        },
      ],
      returns: "`added` and `removed` model ids.",
      pitfalls: [
        "It rejects a profile that is not in `mode: \"allow\"`: a `mode: \"all\"` profile already follows the live catalog.",
        "It replaces the whole `ids` list with every model the catalog lists for the endpoint, so hand-picked entries are lost; nothing runs it automatically.",
      ],
    },
    auth_profile_delete: {
      effect: "write",
      examples: [
        {
          label: "Delete a profile and its stored key",
          args: { id: "team-primary" },
          outcome: "Returns `{ deleted: true }`, or `{ deleted: false }` when the id is unknown.",
        },
      ],
      returns: "`deleted`.",
      pitfalls: [
        "The keychain entry is removed only when no other profile references the same slot.",
        "Presets that point at the profile are not removed; they then report `profileMissing`.",
      ],
    },
  },
})
