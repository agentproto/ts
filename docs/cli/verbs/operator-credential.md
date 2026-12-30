# `agentproto operator-credential`

```text
agentproto operator-credential status
agentproto operator-credential rotate
```

Manage the **operator credential**: a secret file on this machine that the
CLI and `agentproto mcp-bridge` use to show the local daemon that a call comes
from the operator's own tools, not from a session the daemon launched.

The file is `operator-credential` in the agentproto home (`~/.agentproto`, or
`$AGENTPROTO_HOME` when set), mode `0600`. A daemon started with persistence
creates it at start if it is missing, and replaces it if it is empty or
malformed. An embedded server started without persistence does not create it. The daemon keeps only a hash of it.

The value is never printed, logged, or put in an environment variable or an
argument list. Clients do not send the value either: each request carries a
short-lived proof computed from the file at the moment of the call, so the
CLI and the bridge read the file every time and hold nothing between calls.

## `status`

Says whether the file is present and valid, present but empty or malformed
(a daemon started with persistence replaces it at start, or run `rotate`), or missing.
Exit code `0` only when it is present and valid.

## `rotate`

Replaces the secret with a new one. The previous value stops working at once,
with no daemon restart.

## Who presents it

- the CLI commands that talk to the daemon on this machine;
- `agentproto mcp-bridge`, including `--surface approval-cards`.

They do not present it from inside a session the daemon launched
(`AGENTPROTO_SESSION_ID` is set), from any other process the daemon started
(`AGENTPROTO_DAEMON_PID` names a process that is not this one), for a URL that
names a caller session, or
for a host that is not this machine. When the file cannot be read, the call
goes out as an ordinary anonymous call, as before.

In this version the daemon only observes: `GET /identity` reports, per
reserved act, how many calls came with and without this proof. No call is
refused.

## Limits

A program running as the same operating-system user and not confined can read
the file, and a command can clear its environment, the two variables above
included. Only a confinement that closes the home directory holds against it.

## See also

- [`agentproto serve`](./serve.md) for the daemon;
- [`agentproto mcp-bridge`](./mcp-bridge.md).
