# `agentproto approvals`

```text
agentproto approvals panel   [--print]
agentproto approvals propose <rules.json> [--reason <text>]
agentproto approvals confirm <id>
agentproto approvals routing ls      [--json] [--principal <p>]
agentproto approvals routing get     <target> [--principal <p>] [--json]
agentproto approvals routing set     <target> [--channels <a,b>] [--urgency low|normal|high]
                                     [--ttl <ms>] [--on-undelivered wait|deny] [--principal <p>]
agentproto approvals routing unset   <target> [--principal <p>] [--json]
agentproto approvals routing explain <target> [--principal <p>] [--action <a>] [--json]
```

Four parts: `panel` opens the approvals panel, `propose` asks to set the approval rules from a file, `confirm` answers an approval request, or a request to change the approval rules, at the terminal, and `routing` reads and writes where an approval is delivered.

## `panel`

```bash
agentproto approvals panel
agentproto approvals panel --print
```

Opens the approvals panel in your browser, with its "Rules" tab able to read the rules. The command asks the daemon for a one-time code
(`POST /approvals/rules/grant`) with this machine's operator proof, and puts it in the address's fragment (`#code=…`), which a browser never sends
to a server. The code is valid for 60 seconds and works once; the page exchanges it for a token that reads the rules for 15 minutes. The token
lives in the page's memory only: reloading the page needs this command again.

The address is shown only when the browser could not be opened, or with `--print` (which opens nothing and prints the address, for another browser on
this machine). The panel opens on the machine the daemon runs on only. The command is for the operator: it is refused inside an agent session, and by the daemon for any caller that is not the
operator's own proof. It writes nothing.

## `propose`

```bash
agentproto approvals propose rules.json --reason "first set of rules"
agentproto approvals confirm apr_…
```

Opens a request to set the whole `approvals.rules` block held by the file (`{ "defaults"?, "groups"?, "agents"? }`) and prints its id. It is the way to
seal a first set of rules without an agent. It writes and seals nothing: only the answer to the request does, through `confirm` (or the owner's own channel).

The first seal changes the answer of every call that no rule names: each is then asked of the owner. Write `"*"` in `defaults` to say otherwise.

A rule may be written as a list of entries that carry `when`, to apply only while a condition on a host fact holds. For an imported MCP tool, the fact
`server.identity` is the fingerprint of the connection the import resolves to: `mcp_imported_list` and `GET /mcps/imports` give its value for each import,
and the rule compares it with `eq` or `neq`. The value is `hmac-sha256:`, the id of the key it was made under and 64 lowercase hexadecimal digits, computed
under a random key of this installation (a `0600` file of the daemon home, never shown, kept across restarts), so it only means something on this machine;
`contains` and any other shape make the rule one that cannot be read, and the block is then refused whole like any other. What a variable, an argument or a
header holds enters it under that key and is never shown; a value a `secretRefs` entry fills enters as the reference alone, so rotating a secret changes
nothing. A rule written on a value of another key, or for an import whose identity is unknown, has no identity to compare: a condition on it is then unknown,
so a conditional `allow` does not apply and the call is asked.

The command needs a real terminal and is refused inside an agent session. The daemon accepts it (`POST /approvals/rules/request`) only with this machine's
operator proof and no `Origin`. One proposal made this way waits at a time: answer it before making another. A block that cannot be read in full, or that holds
a character which does not show on a screen (controls, direction marks, invisible characters, unusual spaces), is refused. After a daemon restart a waiting
proposal can no longer write anything: refuse it with `confirm` and propose again.

## `confirm`

```bash
agentproto approvals confirm apr_…
```

Answers a request to change the approval rules (one an agent proposed, one the panel sent for confirmation, or one made with `propose`) without the phone. The command reads the request,
shows all of it (the notes the approval page shows first, what it loosens and tightens, whom it replaces, the whole block) and the hash of the request, then asks at the keyboard:
`yes` approves, `no` refuses, anything else leaves the request waiting. The answer carries the hash it showed, so a request that is not the one on screen is refused.
The answer goes through the same engine as the phone card, with the same checks on the sealed rules and the configuration copy and the same journal; the first answer wins.

It has no option that answers for you (no `--yes`), reads nothing from a pipe or a file, and is refused inside an agent session; the daemon accepts it only with this machine's
operator proof (not an anonymous call, a session, an app, a device or a link) and no `Origin`. What the request carries is printed escaped: a rule name cannot hide a line or move the cursor.
The words an agent wrote come last, after the whole block and just before the hash, with every line behind a `  | ` bar. The command reads the request as strictly as the approval page does (the keys and types it knows, a preview that says it is whole): when something does not fit it says what, and it takes only `no`. It never prints "nothing was written" unless the daemon said so, and it prints a warning an approval carries.

### An ordinary approval request

When the id is not a rules change, `confirm` shows everything the daemon says about the request, escaped, and asks the same way. The same gates apply: a real
terminal, never inside an agent session, this machine's daemon and its operator proof, no `--yes`. The answer goes through the approval cards surface, so the
record says it was decided on the `ui_card` channel, not at a terminal. A request for the owner in person is answered in Telegram, a request that does not list
`ui_card` is answered on its own channel, and one with files the terminal cannot show can only be refused.

## `routing`

The delivery half of a target's approval setting (`approvals.routing` in
`~/.agentproto/config.json`, see `docs/reference/approvals-aip7.md`): where
the daemon sends an approval for a principal, per target. The execution mode
and approver stay in `tools.modes` (`agentproto tool-modes`); the two are
resolved separately and a routing change never rewrites a mode pin.

### `ls`

```bash
agentproto approvals routing ls
agentproto approvals routing ls --json
```

Prints the whole table, one block per principal, every line validated the
way a boot validates it (a load-time warning is printed on stderr). With no
line at all, says so.

### `get`

```bash
agentproto approvals routing get app:crm/send_mail
```

Prints one stored line, or says it has none (the call then falls back down
the resolution ladder).

### `set`

```bash
agentproto approvals routing set app:crm/send_mail --channels owner-tg --urgency high
agentproto approvals routing set app:crm/send_mail --on-undelivered deny
agentproto approvals routing set "app:crm/*" --urgency low
```

Merges the given fields over the target's line (a line that already carries
`channels` keeps them unless `--channels` is passed again). `--channels`
takes a comma-separated list of `reach.routes.<principal>` entry ids; a
channel absent from the route is warned and dropped, not refused. Every
write re-validates the WHOLE table the way a boot does: `channels` on a
target pinned `bypass` in `tools.modes` is refused (a bypass call asks no
decision), an unknown target shape is refused, a malformed field is refused,
and nothing is written in those cases.

The write goes over the daemon's operator route
(`POST /approvals/routing/<target>`) and requires the daemon's bearer token,
which the CLI discovers the same way every mutating verb does. There is no
MCP tool that writes this table: a session must never move where its own
approvals are delivered, and `config_set` refuses the key on purpose.

Each write applies hot (the resolver reads the config on the next call) and
appends one hash-chained audit event under the approvals workspace naming
the principal, the target, and the previous and next line.

### `unset`

```bash
agentproto approvals routing unset app:crm/send_mail
```

Removes the line. A line the legacy `approvals.telegramApprovalCards`
setting still derives re-appears on the next read; clear the legacy setting
itself to remove it for good.

### `explain`

```bash
agentproto approvals routing explain app:crm/send_mail
agentproto approvals routing explain app:crm/other --action mail:send
```

How the daemon resolves the target: the line that answers, the priority
level that gave it (exact tool line, the declared action's line, the longest
matching prefix, the app's default, the principal's global `default`, or
nothing), the resolved channels and hints, the level that fixed each field
(`fixed by: channels<-(...) urgency<-(...) ...`), and the table's warnings.
Empty channels read two ways: an explicit `channels: []` pins the session
chat surface only; no line fixing any channel (the resolver reports it with
`channelsFixed` absent) falls back to the whole `reach.routes.owner` route.
The approval always keeps the session chat surface and the approvals list,
never without a control. `--action` resolves the way a tool declaring that
action would.

## Principals

Every sub-verb accepts `--principal <p>` (default `owner`), the block key
the routing applies to. The daemon reads `owner` today.

## MCP equivalent

`approval_routing_explain` exposes the read side over the daemon's MCP
server. It is read-only on purpose; the write path is this CLI over the
daemon's token-gated HTTP route.

## `approvals secure-webhook [slug]`

Existing approval webhooks carried over during the upgrade keep working. This
optional command secures, with your proof, the `telegram` inbound entry of a bot that answers
approvals. In one go it creates a new secret, reads the webhook address the bot
has at Telegram, sets it again with that secret and rewrites the entry. It asks
you to type the address's host name: it must be your own. It needs a real
terminal and is refused inside an agent session.

It stops and changes nothing unless the address is exactly this daemon's public
one followed by `/inbound/<slug>` (`ingress.publicUrl`, or
`AGENTPROTO_PUBLIC_URL` / `AGENTPROTO_PUBLIC_HTTP_ORIGIN` in `daemon.env`), and
when the webhook uses its own certificate. Messages waiting at Telegram are not
dropped: one refused during the swap is delivered again. If Telegram or the
daemon refuses a step, the old secret is set again. If the daemon does not
answer, the new secret is kept: run the command again with the slug. A slug also
renews an entry that already has the proof. No secret or token is printed.
