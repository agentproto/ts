---
name: ap-devices
description: "Pair clients and machines with an agentproto daemon: pair_offer/pending/confirm/decline/list/revoke, device_add/list/rename/revoke/sessions/prompt/offer, and join_token_create/list/revoke. Trigger when asked to pair a phone or another CLI, register a remote machine as a host, drive its sessions, give a phone app a link, or let a CI box or cloud machine join by token."
---

# ap-devices

## MCP profile

`pair_*`, `join_token_*` and most `device_*` tools are on the `admin` and `full`
MCP profiles. `device_offer` and `device_pair_pending` are `full` only. In a
session narrowed to `core`, `orchestrator` or `apps` they are not in
`tools/list`. `device_prompt` and `join_token_*` also need the daemon to have
the matching registry wired, so they can be missing even on `full`.

All traffic between paired machines is end-to-end encrypted and crosses a
rendezvous broker that sees only ciphertext. By default that is the hosted
broker; `pair_offer` says so with `rendezvousIsHostedDefault`.

## Secrets: what never to print

An offer `url`, a join `token`, and a `device_offer` link are bootstrap
secrets. Pass each only to the one place it is for, and never put it in a
log, a chat message, a file in a repository, or a PR. Short pairing codes are
shown to the human, who compares them; they are not a reason to repeat the
offer URL. Use neutral names for machines (`build-box`, `team-laptop`).

## Tools

<!-- tools:pairing -->

<!-- tools:devices -->

<!-- tools:join-tokens -->

## Journey 1: pair a client (phone or another CLI)

1. `pair_offer` (add `ttlMinutes` if the person needs longer than 10 minutes).
   Hand the `url` to the person: the other CLI runs
   `agentproto pair accept "<url>"`; a phone uses `agentproto pair offer --qr`
   or `--url` from a terminal, which gives the web pair page link.
2. When they say the client connected, call `pair_pending` and read out the
   short `code`.
3. **Human gesture:** the person compares that code with the one on the
   client's screen. If it matches, they confirm it themselves: `agentproto
   pair confirm <code>` in a terminal on the daemon's machine, or from a
   device that is already paired. `pair_confirm` is refused to an agent by
   default, so give them the command instead of calling it. If the code does
   not match or the client is unknown, `pair_decline`.
4. `pair_list` shows the result; `pair_revoke` cuts a client off later.

## Journey 2: register a host machine you want to drive

1. On the machine to be driven, `pair_offer` with `host: true`. A plain offer
   is refused by `device_add`.
2. On the controlling daemon, call `device_add` with that `offerUrl` and a
   `name` such as `build-box`.
3. **Human gesture:** the operator of the host machine runs `agentproto pair
   pending` there, then `agentproto pair confirm <code>` with the matching
   code. Until then the host is
   registered on one side only and drives nothing.
4. `device_sessions` lists the host's sessions or tails one; it is read-only
   and needs no opt-in. To send prompts with `device_prompt`, the host must
   also run `agentproto devices allow-spawn on` (off by default; restart the
   daemon for it to apply).
5. Check `device_list` for `online`, `lastError` and `stale` before blaming
   the session.

## Journey 3: a token for a remote machine (CI box, cloud machine)

1. `join_token_create` with a clear `name`. The `token` appears once: store
   it as the box's `AGENTPROTO_JOIN` secret and nowhere else.
2. The box starts `agentproto serve`; at boot it dials in and registers
   itself as a host. The join is best effort: a bad or revoked token logs a
   warning but never stops the box from booting.
3. Verify with `device_list` (the box has `role: "host"`) and
   `join_token_list` (`useCount`, `lastJoinError`).
4. Retire it: `join_token_revoke` stops new joins; a box that already joined
   stays registered until `device_revoke`.

## Journey 4: a phone app link (`device_offer`)

`device_offer` is privileged. It is `full`-only and refuses without a
confirmation channel (approvals on). Pick the narrowest `apps` list; there is
no tool to widen it later. With the default `deliver: "telegram"` the link
goes to the person's chat and never reaches you. **Human gesture:** they open
it on the phone, compare the number it shows with the one in the confirmation
message (the Telegram card or approval page), and confirm there. Use
`device_pair_pending` to see what is waiting; it cannot confirm anything.

## Gotchas

- `pair_pending` (client pairings waiting for a code) and
  `device_pair_pending` (phone app requests from `device_offer`) are two
  different queues.
- Offers expire: 10 minutes by default for `pair_offer` and `device_offer`.
  An expired offer is minted again, never revived.
- `device_revoke` and `pair_revoke` have the same effect on a client.
- `device_add` and `join_token_create` report failures as `{ ok: false,
  message }` in a normal result; check `ok`.
- To run your own broker, `agentproto rendezvous serve` and set
  `pairing.rendezvous` (or pass `rendezvous` to `pair_offer`).

## Pointers

- agentproto: daemon overview and MCP profiles.
- ap-tunnels: exposing the daemon on a public https origin for `device_offer`.
- ap-spawn-agent: sessions, including `sandbox: "device:<fp>"` spawns.
