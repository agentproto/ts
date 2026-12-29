# Phone connection: owner access (interfaces)

The owner of a machine can connect a first AI account from a phone. This page covers the part that decides **who may act**, without the door
that serves the page. It is made of pure interfaces under `packages/runtime/src/accounts/phone-connect/`; nothing in them opens a port, a route
or a page, and none imports the gate, the address or the listener.

## The setting

`accounts.phoneConnect` is `{ enabled, telegramIds, telegramBotIds }` (ids are digits; at most 8 of each). It is closed by default: absent,
`enabled` not `true`, or an empty list opens nothing. A value that is wrong reads as invalid and closes the access.

It is not `apps.ownerOpening`: that one opens app screens and keeps excluding accounts (`apps/owner-opening/closed-set.ts`). Being allowed to
answer approvals (`approvals.humanTelegramIds`) does not allow this either.

Who can write it:

- the local command `agentproto auth phone-connect allow --telegram-id <id> --bot-id <id>`, `revoke (--telegram-id <id> | --all)` and `status [--json]`;
- a host that is itself authorized, from code (`allowPhoneConnect`, `revokePhoneConnect`).

`config_set` refuses the key (`writable: false`), the parent `accounts`, and any path under it; no agent tool calls the writers. The identity is the
Telegram account of the private pairing, written by the operator or the host: it is never something typed on the phone.

## The chain

1. **Proof.** A Telegram Mini App `initData`, checked with Telegram's own Ed25519 key for the accepted bots (`messaging/telegram-init-data-ed25519.ts`,
   shared with owner opening). At most 5 minutes old, at most 60 seconds ahead of the host's clock. A proof made in a group, supergroup, channel or any
   chat context other than private is refused (`chat_type` is signed), as is a proof of another bot or another account.
2. **Exchange.** One single-use code, valid 60 seconds, bound to bot, account, opening and the logical page. The same proof again, within its 5 minutes,
   is served only to that same page of that same opening; anywhere else it is refused. A closed opening does not free its proof for another one.
3. **Redeem.** The code is traded for a page key held in memory, until the opening closes and at most 30 minutes after it opened. A page that reloads
   holds one key; two pages of the same opening are both authorized and belong to the same opening.
4. **Check.** At every request the setting is read again: withdrawing the account, the bot, or switching off refuses the next call and drops the key.
   Nothing is persisted; a restart drops every code, key and opening and the phone is asked for a fresh proof.

## The audit

One line per action: time, action, service, result, Telegram account id and the network address the tunnel entry reported. A refusal carries a fixed
word. Never a code, an official link, a secret, a Telegram proof, a page key or a raw output. The tests plant recognizable values and search every
file and log after a success, refusals and a crash.

## What the door will have to wire

Routes (`state`, `start`, `input`, `cancel` and the exchange), the tunnel-verified client address, limits per address and global before the proof then
per account, the opening id from the gate, the CSP, and the call to `closeOpening` when the gate closes. See the delivery plan.
