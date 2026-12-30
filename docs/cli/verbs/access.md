# `agentproto access`

```text
agentproto access init     --telegram-id <digits> [--name <text>]
agentproto access show     [--json]
agentproto access explain  --identity <provider>:<subject> --permission <name> --resource <path> [--json]
agentproto access bind     --who <principal> --on <resource> (--role <role> | --permissions <a,b>)
                           [--until <timestamp>] [--channel <ids> | --not-channel <ids>]
agentproto access deny     (same options as bind)
agentproto access remove   <binding id>
agentproto access identity add|remove|suspend|activate --person <id> --provider <id> --subject <text>
agentproto access withdraw --telegram-id <digits>
agentproto access repair   [--telegram-id <digits>] [--name <text>]
```

Writes and reads the **access registry**: the persons of this host, the identities that
prove who they are, and what is bound to them. It is a local command for the operator:
it works on the files of this machine and needs no daemon.

**Nothing reads the registry yet.** No door of the daemon decides from it, so writing it
changes nobody's access today. The one exception is `withdraw`, which also removes the
account from `apps.ownerOpening.telegramIds` in `config.json`, the list in use now.

## Where it is

| File (under the agentproto home) | What it is |
|---|---|
| `access/registry.json` | the registry, mode `0600`, in a `0700` directory |
| `access/registry.copy.json` | the last revision written, read by `repair` only |
| `access/registry.broken-*.json` | a broken registry `repair` put aside; never deleted |
| `logs/access-audit.jsonl` | the journal, mode `0600`, append-only |

Each change is one revision. It is made under the registry's lock, checked by the same
strict reader that reads it back, journalled, then written atomically. The journal line
(time, act, ids of the persons and bindings touched, revision before and after, entry)
is written **before** the registry: if the journal cannot be written, nothing changes.
An act cut short after its line leaves a line for a revision that was never written.
The journal holds no name and no account.

## The operator's proof

`show` and `explain` only read. Every other command needs all of:

- a real terminal (nothing is read from a pipe);
- not an agent session (`AGENTPROTO_SESSION_ID` unset);
- this machine's [operator credential](./operator-credential.md), present and valid;
- `yes` typed after the command has shown exactly what will change.

No option answers for you.

## What it refuses to write

- A binding this version does not fully evaluate (a group, a role other than
  `role://owner`, `hours`, `identity_origin`, a person not on record, a path that is
  not one): such a deny would lock you out, such an allow would give nothing. The
  message names the part. Such bindings already in the file are left alone and can be
  removed.
- A binding on an app or anything below it (`host/apps/…`), or to an app (`app://…`).
  A path carries the app's name, so an app reinstalled under the same name would find
  it again. To close an app remotely, use `apps.ownerOpening.closedApps`.
- A deny on a group filled by a rule.
- A `machine` identity whose subject is not `local`, the only one.
- A change that leaves no active owner of `host` with a way in: one person, bound to
  `role://owner` directly on `host` by an allow with no `until` and no `when`, with an
  active identity a human acts through (not an agent key, not a signed link). A deny
  that stops that identity at `host`, for any permission, counts, whoever it names; a
  deny lower in the tree does not. Removing a deny is never refused on this ground.

## `init`

Creates the first person, owner of `host`, with two identities: this machine
(`machine`, `local`) and the Telegram account given. It is for the first time only:
refused if a registry exists, or was written here before and is gone (use `repair`).

## `show`, `explain`

`show` prints the persons, their identities, the bindings and the reader's warnings.
`explain` gives the answer of the decision itself, with its reason and the binding that
decided:

```bash
agentproto access explain --identity telegram:123456789 --permission app.data.read --resource host
```

## `bind`, `deny`, `remove`

A deny wins over every allow. `remove` lifts one binding, any deny included, even one on
`public://all` that blocks everyone: this command does not go through the decision.

```bash
agentproto access deny --who public://all --on host/folders/invoices \
  --role role://owner --not-channel machine
```

## `identity`

Adds, removes, suspends or activates one identity of a person. An added identity is
recorded as `linked` and is active at once: you, at the machine, confirmed it.

## `withdraw`

Takes a Telegram account out of the registry, then out of
`apps.ownerOpening.telegramIds`, so that code still using that list refuses it too. An
emptied list stays in `config.json` and lets nobody in.

If the second write fails, the command says so and exits non-zero: run it again. If the
registry is missing after having been written, or cannot be read, the old list is still
cleared and the command exits non-zero until the registry is repaired and it is run
again.

It only prints, and does not change, the other settings that name the account:
`approvals.humanTelegramIds`, `approvals.permissionTelegramUserIds` and
`accounts.phoneConnect.telegramIds`.

## `repair`

For a registry that is missing or cannot be used (unreadable, invalid, or writable by
others). The broken file is put aside, and:

- if the copy reads **and** is at the revision of the last journal line, it is restored;
- otherwise the command says which acts restoring it would undo (a withdrawn account
  would come back), and offers a new owner record with this machine's identity (and the
  account given with `--telegram-id`), which replaces everything the registry held.

## Limits

- The daemon's file tools (`file_write`, `file_delete`, …) are **not yet closed** to the
  registry: where the workspace contains the agentproto home, an agent can write these
  files through them.
- Any program with a terminal on this machine, running as the same user, can edit the
  files directly. The guards above bind this command, not the disk.

## See also

- [`agentproto operator-credential`](./operator-credential.md)
