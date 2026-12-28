# @agentproto/driver-cli

Reference implementation of the CLI provider specialisation over
[**AIP-30 DRIVER.md**](https://agentproto.sh/docs/aip-30) `defineDriver` —
`defineCliDriver` wraps a binary as a conformant provider: argv templating
against `${input.X}` / `${secrets.X}`, subprocess spawn, exit-code → semantic
error mapping, and text/JSON output parsing.

```ts
import { defineCliDriver } from "@agentproto/driver-cli"

const ghCli = defineCliDriver({
  id: "gh-cli",
  name: "GitHub CLI",
  description: "Wraps gh for PR operations.",
  kind: "cli",
  bin: "gh",
  implements: [
    {
      tool: "./tools/create-pr/TOOL.md",
      version: "^1",
      metadata: { cli: { argv: ["pr", "create", "--title", "${input.title}"] } },
    },
  ],
})
```

## Working directory

`CliDriverDefinition.cwd` (optional, absolute) sets the spawned subprocess's
working directory. Left unset, the subprocess inherits whatever directory the
*host* process happens to be running in — correct for a standalone
TS-authored driver invoked directly, but not what an app-bundled DRIVER.md
usually means.

**Relative paths in an app-bundled cli driver resolve against the app
root**, not the daemon's own cwd. When this driver is loaded from an app
bundle via `@agentproto/app`'s `loadAppBundledTools`, `cwd` is set to the
app root (the directory containing `.agentproto/`) automatically, unless the
DRIVER.md's `metadata.cli.cwd` overrides it — itself resolved relative to the
app root, and rejected at load time if it would resolve outside the app
root.

## Absent inputs and optional flags

A whole `${input.X}` (or `${secrets.X}`) argv element whose value is
`undefined` is dropped from `argv` — the array simply comes out one element
shorter. The flag next to it is a plain literal of your template, so it stays
put: `["--limit", "${input.limit}"]` with no `limit` expands to `["--limit"]`,
and the binary then rejects the call with a flag that has no argument.

That is deliberate: expanding to the string `"undefined"` would be worse, and
a trailing positional argument has nothing to drop alongside it. It is also
why the filters exist — use them for anything a caller may omit:

| Filter | Value set | Value `undefined` / `null` | Other falsy (`0`, `""`, `false`) |
| --- | --- | --- | --- |
| `${input.X \| optional('--flag', input.X)}` | `["--flag", "value"]` | nothing at all | `["--flag", "0"]` — kept as-is |
| `${input.X \| flag('--draft')}` | `["--draft"]` | nothing | nothing |
| `${input.X \| default('main')}` | the value | `["main"]` | `["0"]` — kept as-is |

Only `flag()` treats every falsy value as "skip": `optional()` and
`default()` fall back on `undefined` and `null` alone, so `0` or `""` reach
the binary unchanged.

The drop applies to a token that is the **whole** argv element. Inside a mixed
literal the missing value becomes an empty string instead:
`"--limit=${input.limit}"` with no `limit` expands to `["--limit="]`, not to
nothing — so a flag that has to disappear when unset needs to be a token of
its own, with `optional()`.

```yaml
metadata:
  cli:
    argv:
      - pr
      - list
      - "${input.limit | optional('--limit', input.limit)}"
```

## Input on stdin

By default a tool's input reaches the subprocess only through its `argv`
template, and the child's stdin is closed. One argument cannot carry much:
past about 128 KiB on Linux the launch fails with `E2BIG` before the binary
runs. A tool that takes a large input sets `input: stdin` next to its `argv`:

```yaml
implements:
  - tool: report.record
    version: "*"
    metadata:
      cli:
        argv: [scripts/record.mjs, "${input.run_id}"]
        input: stdin
```

The whole tool input is then written to the child's stdin as one JSON
document and stdin is closed; `argv` is still expanded as usual. `argv` (the
default) keeps the old behaviour. Any other value is refused when the driver
is defined.

## Completion, timeouts, and orphaned children

A call completes on the spawned subprocess's own `exit`, never on its stdio
`close` — the direct child's `exit` only depends on its own lifetime, while
`close` also waits for its stdout/stderr pipes to close. A binary that spawns
its own child with inherited or piped stdio (e.g. headless Chrome) can leave
an orphan holding that pipe open long after the binary's real work is done
(the orphan may even be reparented to pid 1), which would hang `close`
forever even though the tool call itself succeeded. A short drain window
after `exit` still gives any already-in-flight stdio a chance to land before
the streams are torn down.

## The call's ceiling, and what a timeout says

One call gets one deadline, and only when somebody asked for one. `runTool`
takes the tightest ceiling anyone declared — the contract's `timeout_ms`, the
implementation's or the driver's `timeout_override_ms` (AIP-30: an override
narrows, never widens), or the host's own value for that call — and hands it to
the driver as `deadlineMs`. A contract that declares **none** declares no bound:
nothing is invented, and this package's documented default below is then the only
clock, so a search, a download or a render that legitimately runs long is not cut
by a default nobody chose.

A driver invoked outside `runTool` falls back to its own `timeoutOverrideMs`,
then to `DEFAULT_CLI_CALL_TIMEOUT_MS` (30 minutes) — the documented default
AIP-53's "Call timeout" asks every host to have, and asks to be no lower than a
minute, since a binary may legitimately take minutes.

That default is deliberately long, because this driver cannot see the work
behind a call nobody bounded: a bundled tool, a tool an agent generated through
`create_tool`, and a third-party tool all arrive with no `timeout_ms`, a bundled
id may not even declare one in its APP.md (AIP-53 keeps that field for
`imported:` ids), and `timeout_override_ms` may only narrow (AIP-30). A short
default would therefore cut an install, a build, a download or an index whose
author had no way to ask for more. Thirty minutes is the order the host already
uses for a call whose duration nobody bounds.

A tool that knows its work is short — or long — says so where the spec already
lets it: `timeout_ms` in its TOOL.md, which wins over this default. Nothing else
cuts the call: the ceiling is not a heuristic on output, it is the only clock
this driver runs.

At the deadline the WHOLE process group is stopped — SIGTERM, then SIGKILL for
a survivor after a short grace — and the call rejects with a `CliDriverError`
of code `timeout` that names the tool, the delay, the child's last few lines of
output, and the declaration that lifts the ceiling:

```
tool 'render-page' timed out after 1800000 ms; the command and its children
were stopped. declare 'timeout_ms' on the tool to let it run longer. Last
output:
chrome: renderer did not answer
```

`runTool` bounds its own wait too: if a driver never looks at its signal, the
caller still gets an error naming the tool and saying the call timed out,
instead of waiting forever.

## Cancellation

The subprocess is spawned detached (its own process group). On the run's
cancel signal aborting, the WHOLE process group is killed via
`process.kill(-pid)` (SIGTERM, escalating to SIGKILL if a survivor remains
after a short grace period) — not just the direct child — so an orphan sharing
that group doesn't outlive the call.

## Spec

See [AIP-29](https://agentproto.sh/docs/aip-29) for the CLI provider
specialisation and [AIP-30](https://agentproto.sh/docs/aip-30) for the base
`defineDriver` contract. This package is the TypeScript reference
implementation.
