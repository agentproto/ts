import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `tool-mode/mcp-tools.ts` (`tool_modes_get`, `tool_modes_set`),
 * `tool-mode.ts` (the resolution), `docs/cli/verbs/tool-modes.md` (CLI).
 */
export const toolModesToolDoc = defineToolFamilyDoc({
  family: "tool-modes",
  title: "Tool execution modes",
  summary:
    "Read the execution mode each app tool target is pinned to, and pin one: a call then runs without a prompt, or asks through the approval engine.",
  whenToUse: [
    "See which app tool or action runs without a prompt today.",
    "Pin a target to a mode without waiting for the next app release.",
  ],
  workflow: [
    "Call `tool_modes_get` to list the pinned targets; each entry names its mode and who pinned it.",
    "Call `tool_modes_set` with one `target` and one `mode` to pin, or `unset: true` to drop the pin.",
    "A pin applies on the next call; the target's own declared approval class keeps applying otherwise.",
  ],
  cliCommands: [
    {
      verb: "tool-modes",
      command: "agentproto tool-modes list",
      note: "Same record; `set <target> <mode>`, `unset <target>`. The CLI is the operator's view of one daemon.",
    },
  ],
  seeAlso: ["config", "approvals"],
  tools: {
    tool_modes_get: {
      effect: "read",
      examples: [
        {
          label: "Every pinned target",
          args: {},
          outcome: "Returns `{ path, modes }`; each entry has its `mode` (`auto`, `approve` or `bypass`) and the target it pins. A stored `human` pin reads as `approve` with approver `human`.",
        },
        {
          label: "One target",
          args: { target: "app:example-books/post-entry" },
          outcome: "Returns that target's pin only, or `{}` when it has none.",
        },
      ],
      returns: "One `modes` entry per pinned target: the mode the target's calls run under.",
      pitfalls: [
        "A target with no pin falls back to the tool's own declared approval class (or, for a `policy:<name>` tool with a line on the policy target, that line); it is absent from the answer.",
      ],
    },
    tool_modes_set: {
      effect: "write",
      examples: [
        {
          label: "Pin one target",
          args: { target: "app:example-books/post-entry", mode: "bypass" },
          outcome: "The next call to that target runs in `bypass`; an explicit deny verdict from the action gate still applies.",
        },
        {
          label: "Pin one target with an agent approver",
          args: { target: "app:example-books/post-entry", mode: "approve", approver: "agent" },
          outcome: "The next call asks through the approval engine, with `approver: \"agent\"` stored on the request.",
        },
        {
          label: "Pin every tool of one policy",
          args: { target: "policy:example-books-publish", mode: "approve" },
          outcome: "Every tool whose approval class references that policy asks through the approval engine, even when the policy's own answer would let it run.",
        },
        {
          label: "Drop a pin",
          args: { target: "app:example-books/post-entry", unset: true },
          outcome: "The target falls back to its own declared approval class.",
        },
      ],
      returns: "`target` with the pinned `mode`, or `unset: true` after a pin is dropped.",
      pitfalls: [
        "Operator-only: a session caller is refused. The bypass mode especially is a decision for the daemon's owner, never for a session.",
        "Give exactly one of `mode` or `unset: true`. Failures are error results with a code: `invalid_target`, `invalid_mode`, `operator_only`.",
        "`approver` (`human` by default, `agent` or `any`) only rides on `approve`; a stored `human` mode is read as its `approve` alias with approver `human`.",
        "A pin on `policy:<name>` applies after the tool and action pins and before the tool's own declared approval class; it wins over the approval policy's answer.",
        "It is available on the root MCP endpoint only: a scoped child orchestrator does not have it.",
      ],
    },
  },
})
