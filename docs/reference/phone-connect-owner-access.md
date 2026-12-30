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

`config_set` refuses the key (`writable: false`), the parent `accounts`, and any path under it; no dedicated agent tool is wired to the writers (a file write by an agent is outside this, as for every owner-only key). The identity is the
Telegram account of the private pairing, written by the operator or the host: it is never something typed on the phone.

## The chain

Reading is tolerant (a file that cannot be read means closed); writing is strict: `allow` and `revoke` refuse, and write nothing, when
`config.json` exists but cannot be read as a JSON object, read the file back after writing and report a change that was lost, and record
the change in the phone-connect audit log (`<runtime home>/phone-connect/audit.log`, 0600, at most 1 MiB, one older copy kept). `allow`
starts from empty lists when the access was closed, and `revoke` of the last account clears the bots. A revoke never opens anything: on a setting that reads closed it leaves it closed. A write takes the configuration lock (`<config>.lock`, an empty SQLite database whose EXCLUSIVE transaction takes an operating-system file lock; `config/config-lock.ts`). The system drops that lock when its holder exits, `kill -9` included: there is no pid to check, nothing stale to take over and nothing to clean up (the file is never deleted). On a network disk whose file locks do not work, the lock holds nothing and only the commit check (`commitIf`) is left. It needs `node:sqlite` (Node 22.19, the supported minimum); without it, or if the lock file cannot be used, the write is refused, never made without the lock, shared with the other writers listed below, then computes the change from the bytes it read and commits only if `config.json` still holds exactly those bytes (checked right before the rename: the last guard against a writer that does not take the lock, an editor). The lock is waited for up to 5 seconds; after that the write is refused, nothing is written, and a `revoke` says the account may still have access. A `revoke` that was overtaken by an unlocked writer re-reads and applies itself again (up to 8 tries); an `allow` is never retried and reports the write as lost. A write whose commit was refused is never reported as done, even if the file now reads the same. What remains: a writer that does not take the lock (an editor, the VS Code extension, the writers not migrated yet) can still change the file between the check and the rename (microseconds), or write an old copy back after a revoke. Writers on the shared lock: `allow`/`revoke`, `config_set`, `agentproto config set|unset`, the account-slot swap and prefer. Not yet: the other CLI writers (`acp`, `devices`, `mcp`, `tool-modes`, `settings import`, adapter helpers), `tool_modes_set`, the approval routing and rules-change writers, `agentproto config edit` and the VS Code extension. Also for 2b: call `openOpening` only after a verified gesture of the owner.

1. **Proof.** A Telegram Mini App `initData`, checked with Telegram's own Ed25519 key for the accepted bots (`messaging/telegram-init-data-ed25519.ts`,
   shared with owner opening). At most 5 minutes old, at most 60 seconds ahead of the host's clock. A proof made in a group, supergroup, channel or any
   chat context other than private is refused (`chat_type` is signed), as is a proof of another bot or another account.
2. **Exchange.** The proof is traded directly for a page key held in memory, bound to bot, account, opening and the logical page, until the
   opening closes and at most 30 minutes after it opened (on the wall clock and on a monotonic clock). The proof must be dated no earlier than the
   opening (60 seconds of tolerance). The same proof again, within its 5 minutes, is served only to that same page of that same opening; anywhere else
   it is refused. A closed opening does not free its proof for another one, and an opening id is never reopened (past 65,536 closed ids, new openings are refused rather than an old id forgotten). A page that reloads holds one key;
   two pages of the same opening are both authorized and belong to the same opening.
3. **Burning.** `revokeKey`, `revokeAccount` and `revokeAll` burn the proofs involved until they expire. `burnProof(proof)` burns a given proof
   (the door uses it for the proof it sent to the address service); it answers false when it cannot tell, and that means "still usable".
4. **Check.** `openingId` is required: the opening the door serves, never one the holder names. At every request the setting is read again: withdrawing the account, the bot, or switching off refuses the next call and drops the key.
   A withdrawal and a put-back with no call in between cuts nothing (the next call finds the account allowed): to cut a key at once the host first removes the account
   from the setting, then calls `revokeAccount` (in that order: with the account still in the setting, a later exchange of a fresh proof would be served). Nothing is persisted; a restart drops every key and opening and the phone is asked for a fresh proof.

## The audit

One line per action (including `allow` and `revoke` of the setting, and the end of an opening at 30 minutes): time, action, service, result, Telegram account id and the network address the tunnel entry reported. A refusal carries a fixed
word. Never a code, an official link, a secret, a Telegram proof, a page key or a raw output. The tests plant recognizable values and search every
file and log after a success, refusals and a crash.

## What the door will have to wire

The phone is told one generic refusal (`publicRefusal`), whatever the reason (another account, a stale proof, a withdrawn access).
Routes (`state`, `start`, `input`, `cancel` and the exchange), the tunnel-verified client address, limits per address and global before the proof then
per account, the opening id from the gate, the CSP, and the call to `closeOpening` when the gate closes. See the delivery plan.
