# `agentproto access`

```text
agentproto access init     --telegram-id <digits> [--name <text>] [--door telegram]
agentproto access door     telegram on|off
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

The [Telegram door](../../reference/owner-opening-tools.md#who-may-enter-accessdoorstelegram)
can require the registry to authorize a Telegram Mini App account in addition to
`apps.ownerOpening.telegramIds`.
`app.screen.open` admits the account to the screen and `app.tools.use` allows the app's
page tools under the owner-opening checks. The built-in `role://owner` covers both.

## Where it is

| File (under the agentproto home) | What it is |
|---|---|
| `access/registry.json` | the registry, mode `0600`, in a `0700` directory |
| `access/registry.copy.json` | the last revision written, read by `repair` only |
| `access/registry.broken-*.json` | a broken registry `repair` put aside; never deleted |
| `access/registry.copy-replaced-*.json` | the copy set aside when `repair` wrote new records over it |
| `logs/access-audit.jsonl` | the journal, mode `0600`, append-only |

Each change is one revision. It is made under the registry's lock, checked by the same
strict reader that reads it back, journalled, then written atomically. The journal line
(time, act, ids of the persons and bindings touched, revision before and after, digest
of the registry text, entry) is written **before** the registry: if the journal cannot be written, nothing changes.
An act cut short after its line leaves a line for a revision that was never written.
The journal holds no name and no account.

A registry whose revision or digest is not the one on the journal's last line (an act cut
short, a file edited or put back by hand, a lost journal) is still read. `show` warns, and
a command that writes it first prints every person, identity, binding, role, group and
agent of the file and the reader's warnings (what a binding that is not fully evaluated does:
a `deny` with an unknown `when` applies whatever its conditions), says that the journal's
last act may be undone, and asks you to type `accept revision <n>`.
What you accept is the file and the journal as they were shown: if either changed since,
nothing is written.

Putting the registry, its copy **and** the journal all back from an older backup gives no
warning: the three agree with each other.

A journal that is there but cannot be trusted (a link, a pipe, writable by group or
others, another user's, over 16 MiB) is not read as an empty one: nothing is written and
nothing is restored until you correct it or move it away.

## The operator's proof

`show` and `explain` only read. Every other command needs all of:

- a real terminal (nothing is read from a pipe);
- not an agent session (`AGENTPROTO_SESSION_ID` unset);
- this machine's [operator credential](./operator-credential.md), present and valid;
- `yes` typed after the command has shown exactly what will change. What was typed or
  pasted before the question appears is thrown away. Ctrl-C, Ctrl-D or an input that ends
  writes nothing.

In what is printed, control, format and invisible characters, spaces other than the plain
one, blank braille, tag characters and combining marks are written as `\uXXXX`. A name that
holds such characters (a joiner, a vowel sign) is shown with these codes.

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
refused if a registry exists, or was written here before and is gone, which a journal line
or a copy shows (use `repair`).

Add `--door telegram` to create the registry and turn on its Telegram check with one
typed `yes`. The command shows the record and the exact setting before asking, then
writes the registry first. If the config write fails after that, run
`agentproto access door telegram on` to finish.

## `door`

`agentproto access door telegram on` sets `access.doors.telegram` to `"registry"`.
It requires a readable registry with an active owner who has an active Telegram
identity. `agentproto access door telegram off` removes the key and its empty parents.
Both show the setting before and after the change. The preview warns when owner opening
is disabled or invalid, when the list omits a Telegram owner account, and when listed
accounts lack active records and will be refused by the registry check. The commands
refuse unreadable JSON, duplicate keys and unsupported `access` settings.

## `show`, `explain`

`show` prints the Telegram door as `off`, `on` or `unusable`, along with the persons,
their identities, the bindings and the reader's warnings.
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
recorded as `linked` and is active at once: you, at the machine, confirmed it. Nothing
proves that the account belongs to that person, and the command says so, with what it will
hold, before asking. Suspending or removing a Telegram identity does not touch
`apps.ownerOpening.telegramIds`: use `withdraw` for that.

## `withdraw`

Takes a Telegram account out of the registry, then out of
`apps.ownerOpening.telegramIds`, so that code still using that list refuses it too. An
emptied list stays in `config.json` and lets nobody in.

The old list is cleared even when the registry cannot be changed (journal, lock, or an
account that is the last owner's only way in): the command says what remains and exits
non-zero. In the last case the command says what to do first, then run it again: add or
activate the machine identity of that person, run `repair` if another person holds it, or
lift with `remove` the denies it names (those of one owner are enough). If the second write fails, it says so too: run it again. If the registry is missing
after having been written, or cannot be read, the command exits non-zero until the registry
is repaired and it is run again. An unreadable `config.json` is reported: what the old list
holds is then unknown. A journal that cannot be trusted is said before anything is asked,
and only the old list is offered. An account taken out of the file by hand may still be in
the copy `repair` would restore: the command says so and exits non-zero until a change is
written from the file.

It only prints, and does not change, the other settings that name the account:
`approvals.humanTelegramIds`, `approvals.permissionTelegramUserIds` and
`accounts.phoneConnect.telegramIds`.

## `repair`

For a registry that is missing or cannot be used (unreadable, invalid, or writable by
others). The broken file is renamed aside before anything is made trustworthy again, and:

- if the copy reads **and** its digest is the one on the last journal line, it is restored
  as it is. If a deny in it keeps every owner out, the command says so: lift it with
  `remove`. If this machine does not get in with what was restored, the command says so and
  exits non-zero: run `repair` again;
- otherwise the command says which acts restoring it would undo (a withdrawn account
  would come back), and offers a new owner record with this machine's identity (and the
  account given with `--telegram-id`), which replaces everything the registry held. The
  old copy is kept aside, and the new revision is above every one seen.

On a registry that reads but where no active owner of `host` gets in from this machine,
`repair` gives the machine identity to an owner on record for whom that works, or adds a
new owner if there is none, and prints the whole registry it would leave. If the machine
would still not get in, nothing is written and the denies in the way are named, owner by
owner: lift with `remove` those of one owner, then run `repair` again.

## Limits

- To settle before a second person can exist on a host: an added identity is active at
  once, without proof from its holder; denying or disabling a person does not cascade to
  what they gave others; the journal records every act as coming through `machine`.
- Only bindings on apps are refused for surviving their target; this is not checked for
  folders or other resources.
- The daemon's own tools refuse these files (see
  [the files no daemon tool writes](../../reference/protected-files.md)).
- Any program with a terminal on this machine, running as the same user, can edit the
  files directly. The guards above bind this command, not the disk.

## See also

- [`agentproto operator-credential`](./operator-credential.md)
