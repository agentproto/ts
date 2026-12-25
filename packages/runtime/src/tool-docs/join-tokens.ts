import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `devices/tools.ts` (join token tools), `join-token-registry.ts`
 * (lifetime, reuse, error fields), `tool-profiles.ts` (profile),
 * `docs/cli/verbs/devices.md` and `serve.md` (CLI and boot behavior).
 */
export const joinTokensToolDoc = defineToolFamilyDoc({
  family: "join-tokens",
  title: "Join tokens for remote machines",
  summary:
    "Mint a reusable, revocable token that lets a remote machine register itself as a host of this daemon at boot.",
  whenToUse: [
    "Attach CI runners, cloud boxes or other unattended machines as hosts without relaying an offer URL by hand.",
    "Check whether a token was used and whether the box it backs reached `device_list`.",
    "Stop a token from accepting new boxes.",
  ],
  workflow: [
    "Call `join_token_create` with a `name`; copy the returned `token` once into the box's secret store as `AGENTPROTO_JOIN`.",
    "Start `agentproto serve` on the box: at boot it dials in and this daemon registers it as a host.",
    "Call `join_token_list` to see `useCount`, `lastUsedAt` and `lastJoinError`, then `device_list` to confirm the box is a host.",
    "To retire it, `join_token_revoke` stops new joins and `device_revoke` drops a box that already joined.",
  ],
  cliCommands: [
    {
      verb: "devices",
      command: "agentproto devices join-token create ci-runner --ttl 30d --max-uses 5",
      note: "Same as `join_token_create`; prints the token once. `join-token list` and `join-token revoke <id|name>` map to the other tools.",
    },
  ],
  seeAlso: ["ap-devices", "devices", "pairing"],
  tools: {
    join_token_create: {
      effect: "write",
      examples: [
        {
          label: "A token for a CI runner with defaults (90 days, unlimited uses)",
          args: { name: "ci-runner" },
          outcome: "Returns `{ ok: true, id, name, token, rendezvousUrl, expiresAt }`. `token` is shown only now.",
        },
        {
          label: "A short-lived token usable at most 5 times",
          args: { name: "ci-runner", ttlMs: 2592000000, maxUses: 5 },
          outcome: "Same shape; it expires in 30 days and stops accepting new joins after 5 (it becomes inactive; `revokedAt` stays unset).",
        },
      ],
      returns: "`id` (for `join_token_revoke`) and `token` (the `AGENTPROTO_JOIN` value, shown once).",
      pitfalls: [
        "`token` is a secret and cannot be read back: put it straight into the box's secret store, never into a chat, log or file in a repository.",
        "`ttlMs` is in milliseconds (default 90 days), not a duration string; the CLI takes `30d`.",
        "The tool exists only when this daemon has a join-token registry wired. Failures come back as `{ ok: false, message }`.",
        "A token is reusable by design: anyone holding it can register a host on this daemon until it expires or is revoked.",
        "Not available to a session of an app.",
      ],
      aip: [59],
    },
    join_token_list: {
      effect: "read",
      examples: [
        {
          label: "Check the tokens and whether their boxes arrived",
          args: {},
          outcome: "Returns `{ tokens }` with `id`, `name`, `createdAt`, `expiresAt`, `maxUses`, `useCount`, `lastUsedAt`, `revokedAt`, never the secret.",
        },
      ],
      returns: "`tokens[].id` and `.name`, accepted by `join_token_revoke`; `lastJoinError` when the latest registration failed.",
      pitfalls: [
        "`useCount` only proves the token was valid. A box counts as joined when it is in `device_list`; `lastJoinError` tells why it is not.",
      ],
    },
    join_token_revoke: {
      effect: "write",
      examples: [
        {
          label: "Revoke a token by name",
          args: { target: "ci-runner" },
          outcome: "Returns `{ ok: true, revoked: \"ci-runner\" }`; new boxes can no longer join with it.",
        },
      ],
      returns: "`ok`; when nothing matched (or it was already revoked), `message`.",
      pitfalls: ["A box that already joined stays registered as a host until you `device_revoke` it."],
    },
  },
})
