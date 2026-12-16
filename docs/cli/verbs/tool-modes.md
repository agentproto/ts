# `agentproto tool-modes`

```text
agentproto tool-modes list [--json]              every pinned target and its mode
agentproto tool-modes set <target> <mode>        pin one target to a mode
        [--approver human|agent|any]             who answers an approve pin
agentproto tool-modes unset <target>             remove a target's pin
```

The execution mode an app tool call runs under. The daemon reads the setting
on every call, so a change applies on the next call: nothing to reload, no
restart. Stored as the `tools.modes` record of `~/.agentproto/config.json`.

## Modes

| Mode | What a call does |
|------|------------------|
| `auto` | Runs without a prompt; the action gate still decides (`deny` blocks, `ask` routes through the approval engine). |
| `approve` | The approval engine decides, whatever the tool declares. An optional `approver` setting on the line (`human` by default, `agent` or `any`) names who may answer; it is stored on the approval request. |
| `bypass` | Runs without a prompt and the action gate's `ask` verdict is ignored. An explicit `deny` verdict is still applied. Every bypassed call is logged with the mention. |

`human` is a deprecated alias of `approve`: a stored `human` pin reads as
`approve` with approver `human`, and `set` accepts the spelling and stores
`approve`.

A target with no pin falls back to the tool's own declared approval class
(the `approval` field of its `TOOL.md`). A user pin overrides that class on
every tool, `auto`, `always` and `on-mutate` alike. A pin on a
`policy:<name>` target wins over the approval policy's own answer too: an
`approve` pin asks even when the policy allows, a `bypass` pin runs even when
the policy would ask (an explicit `deny` verdict from the action gate still
applies), and an `auto` pin runs without a prompt before the policy is
consulted at all — a policy that would `deny` is not evaluated, only the
action gate's deny applies. Pins are operator-only, so this is the
operator's own decision. With no pin, a `policy:<name>` tool consults the
daemon's policy, which today answers `approve` — the call asks through the
approval engine.

## Targets

A target names what the mode applies to. The daemon has one target grammar
(`permissions/target-id.ts`), shared by the modes, the action gate and the
approval engine:

| Target | Applies to |
|--------|------------|
| `app:<appId>/<toolId>` | One app-bundled tool. |
| `action:<action>` | Every tool whose `TOOL.md` declares it performs that action. |
| `policy:<name>` | Every tool whose `approval` field references that policy. |
| `agentproto/<name>` | A native daemon tool. |
| `<alias>/<tool>` | An imported MCP tool. |
| `harness:<harness>/<tool>` | A harness tool call. Known to the grammar, not yet a mode target. |
| `workflow:<workflowId>/<stepId>` | A workflow step. Known to the grammar, not yet a mode target. |

Every space matches a trailing `*` as a prefix (`app:crm/*`); an exact id wins
over a prefix. `tool-modes` accepts the `app:`, `action:`, `policy:` and
imported `<alias>/<tool>` targets today: no call site produces the `harness:`,
`workflow:` or native spaces yet, so a pin on one is refused rather than
stored and never read.

A `TOOL.md` declares the action it performs under a namespaced metadata key:

```yaml
metadata:
  agentproto.action: books:create
```

At app load the declared action is registered in the action gate's registry,
so the call is classified and a user setting can target the action id.

## Subcommands

### `list`

```bash
agentproto tool-modes list
# → app:example-books/post-entry approve (approver: agent)
agentproto tool-modes list --json
```

Prints one `target mode` line per pin (or JSON), sorted by target. A pin whose
line carries `approver` shows it as `approve (approver: <approver>)`. With no
pin at all, says so and exits 0.

### `set`

```bash
agentproto tool-modes set app:example-books/post-entry approve
agentproto tool-modes set app:example-books/post-entry approve --approver agent
agentproto tool-modes set action:example-books:create bypass
```

Pins one target. An unknown target shape or mode exits 2 without writing.
`--approver human|agent|any` names who may answer an `approve` pin (`human`
by default); it is refused on `auto` and `bypass`. `human` is accepted as
the deprecated alias of `approve` and stored as `approve`.

### `unset`

```bash
agentproto tool-modes unset app:example-books/post-entry
```

Removes a target's pin. The tool falls back to its own declared class.

## MCP equivalents

`tool_modes_get` / `tool_modes_set` expose the same record over the daemon's
MCP server. `tool_modes_set` is operator-only: a session caller is refused.
The `bypass` mode is a decision for the daemon's owner, never for a session.
