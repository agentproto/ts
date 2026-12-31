import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `create-tool-tool.ts` (create_tool, delete_tool, created_tool_call,
 * limits and approval payload), `create-agent-tool.ts` (create_agent),
 * `commands/agent.ts` in the CLI (`agent create`).
 */
export const toolAuthoringToolDoc = defineToolFamilyDoc({
  family: "tool-authoring",
  title: "Authoring tools and agents",
  summary:
    "Let an agent write a new tool (a TOOL.md plus its driver) or a new agent manifest in the workspace, run the tools it wrote after a human approves each call, and delete them.",
  whenToUse: [
    "A repeatable action needs its own small tool (a CLI command or an HTTP call) that does not exist yet.",
    "Run a tool created with `create_tool`.",
    "Write an AGENT.md for a new agent in this workspace.",
  ],
  workflow: [
    "The calling agent's own AGENT.md must grant `create_tool` in `actions.granted`; the daemon reads it from the session, never from the arguments.",
    "Call `create_tool {id, description, driver}`; the files are written under `.agentproto/tools/<id>/` and `.agentproto/drivers/<id>/`.",
    "Call `created_tool_call {id, args}` once: it is refused with the exact `approval_request` to make. Make that request, wait for the human (`approval_wait`), then repeat the call with the same `id`, the same `args` and the `approvalId`.",
    "Remove a tool with `delete_tool {id}`. `create_agent` writes `.agents/<id>/AGENT.md`, optionally granting actions.",
  ],
  cliCommands: [
    {
      verb: "agent",
      command: "agentproto agent create reviewer --description \"Reviews pull requests\"",
      note: "Operator-side twin of `create_agent`; `--grant <action>` lets the operator grant freely. Without `--model` the agent takes the installation's default.",
    },
  ],
  seeAlso: ["approvals", "ap-apps"],
  tools: {
    create_tool: {
      effect: "write",
      examples: [
        {
          label: "A CLI tool",
          args: {
            id: "count-lines",
            description: "Count the lines of a file in the workspace.",
            driver: { kind: "cli", bin: "node", argv: ["scripts/count-lines.js", "${input.path}"] },
            inputs: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
          },
          outcome: "Writes `TOOL.md` and `DRIVER.md`; returns `{id, toolPath, driverPath}`. The tool's approval class is `always`.",
        },
        {
          label: "An HTTP tool",
          args: { id: "ping-status", description: "Read the status endpoint.", driver: { kind: "http", baseUrl: "https://example.com", method: "GET", path: "/status" } },
          outcome: "Same, with an HTTP driver.",
        },
      ],
      returns: "`id` for `created_tool_call` and `delete_tool`, and the two file paths.",
      pitfalls: [
        "Default-denied: a caller whose AGENT.md lacks `create_tool` in `actions.granted`, or that has no manifest, is refused. The refusal names the operator's way out (`agentproto agent create <name> --grant create_tool`, then a session started with that agent); relay it, you cannot grant it yourself.",
        "`id` must match `^[a-z][a-z0-9._-]{1,63}$`. A `cli` driver needs `bin` and a non-empty `argv` (stdout must be JSON; `${input.<name>}` is replaced by that input); an `http` driver needs `baseUrl`.",
        "A tool cannot be overwritten before it is 1 hour old, and `force: true` only overwrites a tool this verb wrote, never a hand-written one.",
        "Writes are serialised: one create or delete at a time.",
      ],
      aip: [14, 30],
    },
    created_tool_call: {
      effect: "external",
      examples: [
        { label: "First call, without an approval", args: { id: "count-lines", args: { path: "README.md" } }, outcome: "Refused with `{error: \"approval_required\", request}`; `request` is the exact `approval_request` to make (kind `created_tool_call`, payload `{tool, args, toolSha256}`)." },
        { label: "Second call, after the human approved", args: { id: "count-lines", args: { path: "README.md" }, approvalId: "apr_example" }, outcome: "Consumes the approval and runs the tool once; returns the tool's output." },
      ],
      returns: "The tool's output; or `request` to pass to `approval_request`.",
      pitfalls: [
        "Every call needs its own approval, whatever approval class the TOOL.md declares: the creator wrote that class and cannot relax the gate.",
        "The approval is bound to the exact `id`, `args` and the tool's files; it is void if any of them changes, and it is single-use.",
        "Only tools carrying the authoring marker run here; a hand-written or app-bundled TOOL.md does not.",
        "The created tool does not appear as its own MCP tool; call it only through this verb. Not available to a session of an app.",
      ],
      humanGate: {
        when: "Every call.",
        action: "A human approves the `created_tool_call` approval raised with `approval_request` (they see the tool, the arguments and a preview of the driver).",
      },
      aip: [7],
    },
    delete_tool: {
      effect: "write",
      examples: [{ label: "Remove a created tool", args: { id: "count-lines" }, outcome: "Removes the TOOL.md and DRIVER.md pair; returns `{id, deleted}` with the removed paths." }],
      returns: "`id` and the `deleted` paths.",
      pitfalls: [
        "Same caller-bound `create_tool` grant as `create_tool`.",
        "Refused before the tool is 1 hour old, and at most 5 deletes per agent per day.",
      ],
    },
    create_agent: {
      effect: "write",
      examples: [
        { label: "A plain agent", args: { id: "reviewer", description: "Reviews pull requests." }, outcome: "Writes `.agents/reviewer/AGENT.md` with this installation's default model and returns `{id, path}` (plus `warnings` when the fallback model was used)." },
        { label: "An agent that may author tools", args: { id: "toolsmith", grants: ["create_tool"] }, outcome: "Same, with `actions.granted: [create_tool]`; works only if the caller's own manifest holds that grant." },
      ],
      returns: "`id` and the manifest `path`.",
      pitfalls: [
        "An existing manifest is not overwritten unless `force: true`.",
        "Without `model`, the installation's default is used: the model role `agent.default` (`agentproto config set models.agent.default <model-id>`), else the model the default harness presets agree on. With neither, the agent gets `claude-sonnet-5` and the result carries a `warnings` entry naming the fix.",
        "`grants` defaults to none, and a caller can only grant what its own manifest holds, so an agent cannot mint one more privileged than itself; a call with no caller identity can grant nothing.",
        "A grant such as `create_tool` lets the new agent add code the daemon runs: grant it deliberately.",
      ],
      aip: [42],
    },
  },
})
