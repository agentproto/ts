import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `devices/pairing-tools.ts` (every tool claim), `devices/pairing-registry.ts`,
 * `tool-profiles.ts` (profile), `docs/cli/verbs/pair.md` (CLI).
 */
export const pairingToolDoc = defineToolFamilyDoc({
  family: "pairing",
  title: "Pairing a client with this daemon",
  summary:
    "Mint a one-time pairing offer, confirm or decline the client that used it, and list or revoke paired clients.",
  whenToUse: [
    "Let a phone browser or another machine's CLI remote-control this daemon over an end-to-end encrypted channel.",
    "Decide on a client that just connected: compare its short code, then confirm or decline it.",
    "See who is paired with this daemon and cut one off.",
  ],
  workflow: [
    "Call `pair_offer` to get the offer `url`; hand it to the client (`agentproto pair accept \"<url>\"`, or the web pair page).",
    "The client connects; call `pair_pending` to read its short `code` and compare it with the code on the client's screen.",
    "The owner confirms the matching code with `agentproto pair confirm <code>` on the daemon's machine or with `pair_confirm` through an already paired device. `pair_decline` drops the pending pairing.",
    "Later, `pair_list` shows the paired clients and `pair_revoke` (fingerprint or name) removes one.",
  ],
  cliCommands: [
    {
      verb: "pair",
      command: "agentproto pair offer --ttl 10m",
      note: "Same as `pair_offer`; also draws a QR code (`--qr`) or prints the web pair page link (`--url`), which have no MCP tool.",
    },
    {
      verb: "pair",
      command: "agentproto pair accept \"<offer-url>\" --name my-laptop",
      note: "Client side: runs on the machine that receives the offer. No MCP tool.",
    },
    {
      verb: "pair",
      command: "agentproto pair pending",
      note: "Same as `pair_pending`; `pair confirm <code>`, `pair decline <code>`, `pair ls` and `pair revoke <target>` map to the other tools.",
    },
    {
      verb: "pair",
      command: "agentproto pair exec my-laptop -- sessions ls",
      note: "Client side: runs a verb against a paired daemon. No MCP tool.",
    },
    {
      verb: "rendezvous",
      command: "agentproto rendezvous serve --port 8788",
      note: "Runs your own broker for `pair_offer`'s `rendezvous` field. Operator-only, no MCP tool.",
    },
  ],
  seeAlso: ["ap-devices", "devices", "join-tokens", "permissions"],
  tools: {
    pair_offer: {
      effect: "write",
      examples: [
        {
          label: "A remote-control offer valid for 10 minutes (the default)",
          args: {},
          outcome:
            "Returns `{ url, fingerprint, rendezvous, rendezvousIsHostedDefault, expiresAt }`. `url` is an `agentproto://pair?...` link.",
        },
        {
          label: "A host-scoped offer through your own broker, valid for one hour",
          args: { host: true, ttlMinutes: 60, rendezvous: "wss://rdv.example.com/v1" },
          outcome:
            "Same shape plus `scope: \"host\"`: the accepting side may register this daemon with `device_add`, not only remote-control it.",
        },
      ],
      returns:
        "`url` (the bootstrap secret to hand to the client), `fingerprint` (the daemon identity to compare), `expiresAt`, `rendezvousIsHostedDefault`, `scope` when host.",
      pitfalls: [
        "`url` is a secret: it carries a single-use token. Pass it only to the intended client and never log or repeat it.",
        "With no `rendezvous` argument and no `pairing.rendezvous` in config, the offer routes through the hosted broker; `rendezvousIsHostedDefault: true` says so. The broker relays only ciphertext.",
        "`ttlMinutes` is 1 to 1440; the default is 10.",
        "Minting the offer grants nothing: a client that uses it is held pending until `pair_confirm`.",
        "Not available to a session of an app.",
      ],
      aip: [59],
    },
    pair_pending: {
      effect: "read",
      examples: [
        {
          label: "See who is waiting for a decision",
          args: {},
          outcome: "Returns `{ pending }`: one row per client that finished the handshake, each with a short code to compare.",
        },
      ],
      returns: "`pending[]` rows: the short `code` and the fingerprint to pass to `pair_confirm` or `pair_decline`.",
      pitfalls: [
        "A pending pairing lives in memory only: it is dropped when the offer expires or the daemon restarts.",
        "The client-supplied name is not a trustworthy identifier; decide on the code or the fingerprint.",
      ],
      aip: [59],
    },
    pair_confirm: {
      effect: "write",
      examples: [
        {
          label: "Confirm the client whose code matches its screen",
          args: { target: "7QK2" },
          outcome: "Returns `{ ok: true, confirmed: \"7QK2\" }`; the pairing is persisted and served from now on.",
        },
      ],
      returns: "`ok`; on failure `reason` and `message` (for example an ambiguous code).",
      pitfalls: [
        "`target` is the short code or the full fingerprint, never the client name.",
        "A code that matches more than one pending pairing promotes nothing; use the fingerprint.",
        "By default, confirmation requires operator proof or an already paired device. Give the owner the short code and the command `agentproto pair confirm <code>` to run on the daemon's machine.",
        "After confirmation the client can drive this daemon: confirm only a client you expected.",
        "Not available to a session of an app.",
      ],
      humanGate: {
        when: "always",
        action:
          "The owner compares the short code from `pair_pending` with the code shown on the client's screen, then confirms it from a terminal on the daemon's machine or from an already paired device.",
      },
      aip: [59],
    },
    pair_decline: {
      effect: "write",
      examples: [
        {
          label: "Drop a pending client that you do not recognise",
          args: { target: "7QK2" },
          outcome: "Returns `{ ok: true, declined: \"7QK2\" }`; nothing is persisted.",
        },
      ],
      returns: "`ok`; on failure `reason` and `message`.",
      pitfalls: ["Same targeting as `pair_confirm`: short code or fingerprint, an ambiguous code drops nothing."],
      humanGate: {
        when: "when the code does not match, or the client is unexpected",
        action: "The human compares the codes and says to decline; declining never needs a secret.",
      },
      aip: [59],
    },
    pair_list: {
      effect: "read",
      examples: [
        {
          label: "List paired clients",
          args: {},
          outcome: "Returns `{ pairings }` with `name`, `fingerprint`, `createdAt`, `lastSeen`, `rendezvous`, plus `scope` and `legacy` when set.",
        },
      ],
      returns: "`pairings[].fingerprint` and `.name`, accepted by `pair_revoke`.",
      pitfalls: [
        "Pending pairings are not listed; use `pair_pending`.",
        "A `legacy: true` entry came from the retired `pair/v1` protocol and cannot connect: re-pair, then revoke it.",
      ],
    },
    pair_revoke: {
      effect: "write",
      examples: [
        {
          label: "Revoke a client by name",
          args: { target: "my-laptop" },
          outcome: "Returns `{ ok: true, revoked: \"my-laptop\" }`; its channels close and it is removed from the persisted pairings.",
        },
        {
          label: "Delete a pairing outright, tombstone included",
          args: { target: "my-laptop", force: true },
          outcome: "Returns `{ ok: true, revoked: \"my-laptop\", force: true }`; nothing keeps parking on its rendezvous routes.",
        },
      ],
      returns: "`ok`; when nothing matched, `message`.",
      pitfalls: [
        "A revoked client that retries is told it was unpaired instead of seeing the daemon as offline, for about two weeks (the tombstone keeps its rendezvous connections open meanwhile). `force: true` skips that, or drops an existing tombstone.",
        "`device_revoke` has the same effect for a client device.",
      ],
      aip: [59],
    },
  },
})
