import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `config-tools.ts` (config_get, config_set), `config-schema.ts`
 * (key registry), `docs/cli/verbs/config.md` (CLI).
 */
export const configToolDoc = defineToolFamilyDoc({
  family: "config",
  title: "Daemon configuration",
  summary:
    "Read every registered setting of the daemon with its effective value and origin, and change one key at a time through the registry's allowlist.",
  whenToUse: [
    "Check what value is really in force for a setting, and whether an environment variable overrides it.",
    "Change one daemon setting, for example a model role, without editing the file by hand.",
    "See whether a change needs a daemon restart.",
  ],
  workflow: [
    "Call `config_get` (for one `section` or a list of `keys`) and keep the returned `revision`.",
    "Call `config_set` with one `key` and either `value` or `unset: true`, passing `revision` to refuse a write over someone else's edit.",
    "Read `applied` (`hot` or `restart-required`) and `shadowedByEnv` in the answer; the daemon is never restarted for you.",
  ],
  cliCommands: [
    {
      verb: "config",
      command: "agentproto config get daemon.label",
      note: "Same file; `config set <key> <value>`, `config unset <key>`, `config show|path|edit`. The CLI is not limited to the writable keys the MCP tool allows.",
    },
  ],
  seeAlso: ["model-list", "auth-profile"],
  tools: {
    config_get: {
      effect: "read",
      examples: [
        {
          label: "One section",
          args: { section: "models" },
          outcome: "Returns `{ revision, path, keys }`; each key has `value`, `effective`, `source`, `apply`, `pendingRestart`, `writable`, `label`, `help`, `valueType`.",
        },
        {
          label: "Specific keys",
          args: { keys: ["daemon.label", "models.review.small"] },
          outcome: "Returns only those rows.",
        },
      ],
      returns: "`revision` for `config_set`, and per key `effective`, `source` (`env`, `config` or `default`) and `writable`.",
      pitfalls: [
        "A wildcard key such as `acpAgents.*.bin` expands to the entries actually present, never invented ones.",
        "`pendingRestart` is true when the file differs from what the running daemon booted with; `effective` then still shows the running value.",
        "A secret field shows only `secret: { set, fingerprint?, last4? }`: no tool returns the secret itself.",
        "`section` is one of `wallets`, `harnesses`, `models`, `defaults`, `remote`, `daemon`, `advanced`.",
      ],
    },
    config_set: {
      effect: "write",
      examples: [
        {
          label: "Set a model role",
          args: { key: "models.review.small", value: "claude-sonnet-5-5" },
          outcome: "Returns `{ ok: true, key, applied: \"hot\", revision }`, plus `warnings` when the catalog does not know the model.",
        },
        {
          label: "Guarded write, then delete a key",
          args: { key: "daemon.label", unset: true, revision: "<revision from config_get>" },
          outcome: "Returns `{ ok: true, applied: \"restart-required\", revision }`, or `stale_revision` when the file changed since.",
        },
      ],
      returns: "`applied`, `shadowedByEnv` and the new `revision`.",
      pitfalls: [
        "Give exactly one of `value` or `unset: true`. Failures are error results with a code: `unknown_key`, `not_writable`, `invalid_value`, `invalid_config`, `stale_revision`, `write_failed` (another process holds the configuration lock; nothing was written, try again), `operator_only`.",
        "Secret fields and lockout fields such as `daemon.port` are not writable here: use auth profiles for secrets, and edit the file by hand for lockouts. Edit `apps.linkPolicy` by hand too: an invalid policy prevents configuration writes until the file is corrected.",
        "A session cannot write `defaults.messaging.*`, `defaults.identity.*` (`defaults.identity.anonymousOperator` and `defaults.identity.originAsToken` also need a call that carries the operator proof, not just an anonymous local call), `defaults.tasks.operatorDelegates` or `defaults.tasks.steward`; only the operator can.",
        "`features.deviceSpawnAllow` requires local operator proof and applies on the next request.",
        "It is available on the root MCP endpoint only: a scoped child orchestrator does not have it.",
        "An environment variable that overrides the key (`shadowedByEnv`) keeps winning over the value just written. Not available to a session of an app.",
      ],
    },
  },
})
