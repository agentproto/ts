# `agentproto reach`

```text
agentproto reach connect <kind> [--timeout <seconds>]
agentproto reach status [--json]
agentproto reach test <id> [--timeout <seconds>] [--json]
```

Connect a messaging bot to the local daemon from the terminal, read the saved
connections and send test cards. Everything happens over the daemon's
authenticated loopback routes (`/reach/connect*`, `/reach/connections*`); no
public address or webhook is needed. Supported kinds today: `telegram`.

## `connect` — pair a bot

```bash
agentproto reach connect telegram
```

1. The command needs a terminal: it refuses a non-interactive run (no TTY)
   before reading any credential.
2. It prompts for the bot credential at a **masked** terminal prompt. The
   credential is never accepted as a command-line argument, never printed and
   never written to output, logs or connection metadata. For Telegram, create a
   bot with @BotFather and paste its token.
3. The daemon verifies the credential (`getMe`) and checks that the bot has no
   active webhook (`getWebhookInfo`). An active webhook is left untouched and
   refused; `deleteWebhook` is never called.
4. The daemon prints a six-digit **one-time bearer pairing code** once, to this
   command only. Open a private chat with the bot and send that code. The code
   is private: anyone who sends it first from a private chat pairs their
   account, so do not share it. It expires after ten minutes. Five wrong
   eligible code messages across all senders destroy the pending pairing
   (`bind_locked`); run the command again to get a new code.
   On a host with no encrypted secret store (the Linux 0600 file fallback),
   the command asks a clear question, default **no**, before any pairing code
   is generated. `--accept-plaintext-storage` answers it up front; without
   that option a declined answer leaves nothing saved and generates no code.
   The fallback file is created directly with mode 0600 and its directory is
   tightened to 0700, including when a looser file already existed.
5. Once paired, the daemon saves the bot token in the platform secret store
   and the connection metadata in `~/.agentproto/reach/connections.json`
   (0600 file in a 0700 directory, atomic writes). It then sends a small test
   card to the paired private chat. Press one of its buttons in Telegram; the
   card has no authority over any real action and only proves the round trip.
   The command prints the answer and exits.

The pairing only accepts messages in a private bot conversation. A callback is
accepted only from the paired chat and sender, for the active card's message
id and test, and only once. The answer and its cursor are saved before the
answer is announced or the callback is acknowledged.

`--timeout <seconds>` bounds how long the command waits for the answer
(default at most twenty minutes, covering the pairing code window and the
extended test window); the wait is bounded even if the daemon goes offline.

## `status` — saved connections

```bash
agentproto reach status
agentproto reach status --json
```

Lists each saved connection with its bot, chat and sender ids, the **real**
secret-storage backend and its state:

- `storage` names the backend the daemon actually used. On Linux the 0600 file
  fallback is reported as **unencrypted** (`osEncrypted: false`). A host with
  no supported secret backend refuses to save a connection
  (`storage_unsupported`).
- `state` is `active`, or names the problem: `secret_unreadable`,
  `poll_conflict`, `webhook_active`, `proof_refused`,
  `storage_unsupported`, `stopped`.
- `last test` is the last completed test answer, preserved across daemon
  restarts. In-progress tests do not survive a restart.

Saved connections resume polling when the daemon restarts, from the persisted
update cursor. There is one reader per bot: a `409` polling conflict stops the
reader and reports `poll_conflict`; dedicate a bot to one reader (including
across hosts and when another reader, such as a separate authority process,
polls the same bot). The connection directory is locked to one instance: a
second instance is refused (`store_locked`) until the owner releases the lock,
and a lock left by a crashed process is reclaimed. If shutdown reaches its
wait limit, Reach keeps the lock while a write is in flight or a live process
holds the guard, then completes the release in the background.

A crash during a lock operation can leave `lock.json.guard` behind. The daemon
log and the Reach CLI show the path and removal command. Stop all daemons using
the directory before removing the guard and restarting. If the connection index
cannot be read, mutations and reconciliation stay suspended until it can be read
again.

## `test` — send a new test card

```bash
agentproto reach test <connection-id>
agentproto reach test <connection-id> --json
```

Sends a new test card to an already-connected bot without asking for the token
again. The daemon reads the token from the secret store. A stale button from an
older card or from before a restart is rejected cleanly. The answer is printed
when the button is pressed. `--timeout` bounds the wait (at most ten minutes).

## Errors

The CLI and daemon use fixed error codes; no error echoes a token.

| code | meaning |
| --- | --- |
| `proof_refused` | the provider refused the credential |
| `webhook_active` | the bot has an active webhook; remove it or use another bot |
| `poll_conflict` | another reader is polling this bot |
| `bind_locked` | five wrong codes destroyed the pending pairing; run the command again to get a new code |
| `expired` | the pairing or test expired |
| `secret_unreadable` | the saved secret could not be read |
| `secret_write_failed` | the secret could not be saved; nothing was connected |
| `storage_unsupported` | no supported secret storage on this host |
| `plaintext_storage_required` | only the unencrypted Linux file fallback is available; accept it explicitly before a code is generated |
| `storage_changed` | the secret-storage backend changed after the code was generated; run the command again |
| `storage_cleanup_pending` | a previous secret could not be removed yet; retry later |
| `store_locked` | another instance holds the connection directory |
| `store_failed` | connection metadata could not be read or saved; partial writes rolled back |
| `send_failed` | the test card could not be sent |
| `already_connected` | this bot is already connected to this daemon |
| `daemon_restarted` | the daemon restarted while waiting; run the command again |
| `network_error` | the provider could not be reached; transient failures retry with bounded backoff |
| `not_found` | unknown connection or progress id |
| `unknown_kind` | no descriptor is registered for this kind |
