import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `session-tools.ts` and `capabilities-inventory.ts`
 * (capabilities_inventory), `agent-tools.ts` (role_list),
 * `mcp-server/src/self-inspect-tool.ts` (self_inspect), `tool-help-mcp.ts` and
 * `tool-help-family.ts` (tool_help), `command-tools.ts` (tool_calls_list).
 */
export const introspectionToolDoc = defineToolFamilyDoc({
  family: "introspection",
  title: "Introspection: tools, roles, capabilities and call history",
  summary:
    "Ask the daemon about itself: how a tool works, which roles, MCP servers and skills exist, what an agent manifest declares, and which tool calls ran.",
  whenToUse: [
    "Read the long-form guide of a tool before using it in an unfamiliar way.",
    "Check which roles a session may spawn, or which MCP servers and skills a harness will see.",
    "Inspect your own agent manifest, or audit the tool calls of a session.",
  ],
  workflow: [
    "Call `tool_help` with a tool `name` (and a `topic` heading to read one section).",
    "Call `role_list` before spawning with a role, and `capabilities_inventory` to see MCP servers and skills.",
    "Call `tool_calls_list` with a `sessionId` to see what that session ran, or with no session for the latest calls across sessions.",
  ],
  cliCommands: [
    {
      verb: "tools",
      command: "agentproto tools --json",
      note: "Lists the daemon tools this caller may call, with `name`, `description`, `inputSchema` and `access`: the same list `/mcp` gives the same caller. Needs a running daemon.",
    },
    {
      verb: "call",
      command: "agentproto call tool_help --name agent_start",
      note: "Calls one daemon tool by its MCP name through the same per-caller path as `/mcp`. One `--<field>` option per scalar input field; `--input <@file.json|json>` for the rest; `agentproto call <name> --help` lists the options.",
    },
  ],
  seeAlso: ["ap-tool-index", "agent", "session-lifecycle", "ap-import-mcp"],
  tools: {
    tool_help: {
      effect: "read",
      examples: [
        {
          label: "Read a tool's guide",
          args: { name: "agent_start" },
          outcome: "Returns the long-form doc, or the family doc when the tool has one.",
        },
        {
          label: "Read one section",
          args: { name: "agent_start", topic: "Pitfalls" },
          outcome: "Returns only that `##` section; if it does not exist the full doc is returned with a note.",
        },
      ],
      returns: "Markdown text.",
      pitfalls: [
        "A tool with no doc answers that it has none and points at tools/list; an unknown name is an error that suggests close names.",
        "When the tool is not exposed by the active MCP profiles, the answer ends with a note naming the profiles that expose it.",
      ],
    },
    role_list: {
      effect: "read",
      examples: [
        {
          label: "List spawn roles",
          args: {},
          outcome: "Returns `{ roles }`, one row per role with `name`, `level`, `delegation`, `spawnable`, and `delegatesTo` when declared.",
        },
      ],
      returns: "`roles[].name`, accepted as `role` by `agent_start`; `spawnable` names the roles this role may start in turn.",
      pitfalls: [
        "The built-in roles are `executor` and `supervisor`; custom roles come from installed role packs.",
        "It only reads the registry: it never grants or denies a spawn.",
        "`limit` is capped at 200; the rows are already compact.",
      ],
    },
    capabilities_inventory: {
      effect: "read",
      examples: [
        {
          label: "Read the full inventory",
          args: {},
          outcome:
            "Returns `{ mcp, skills }`: imported and discovered MCP servers with status and tool count, which harnesses get the daemon's own mount, installed skill packs, and skills per harness.",
        },
      ],
      returns: "`mcp.imported[]` (`status`, `toolCount`, `usedBySessions`, `reach`), `mcp.discovered[]`, `mcp.daemonMountByHarness`, `skills.packs`, `skills.byHarness`, `skills.defaults`.",
      pitfalls: [
        "It never connects to an MCP server just to count tools: `toolCount` is only present for a connected server.",
        "It never fetches a skill pack from the network, and shows header and env key names behind secret references, never their values.",
        "A section that failed carries an `error` field instead of failing the whole call.",
      ],
    },
    capabilities_catalog: {
      effect: "read",
      examples: [
        {
          label: "Read the capability catalogue",
          args: {},
          outcome:
            "Returns `{ version, generatedAt, counts, items, blocks }`: workflow definitions, routines, cron jobs, created/hand-authored workspace and app-bundled tools, and MCP servers as items, with `blocks.workflows`, `blocks.schedules`, `blocks.tools`, `blocks.mcp` (bundles and daemon MCP status) and `blocks.skills`.",
        },
      ],
      returns:
        "`items[]` (`key`, `kind`, `ref`, `name`, `source`, `status`, `relations`, `details`), `counts`, `blocks.schedules` (`error?`, `errors?`), `blocks.tools` (`error?`, `errors?`), `blocks.mcp.bundles`, `blocks.mcp.daemon` (`endpoints`, `tools.count`, `config`, `remote` without token, `sessions`, `observation`), `blocks.skills`. Workflow details carry `recentRuns`, `lastRun`, `lastError` and `declaredTriggers` (unwired); routine/cron items carry job/workflow links; tool details carry provenance (`created` with the authoring marker, `workspace` for hand-authored tools, or `app`), approval and a paired driver detail (`kind`, `supported` when its cli/http dispatch config is present, normalized `implements` ids, `secretNames` only).",
      pitfalls: [
        "Read-only: never writes, never reconciles routines, never creates or deletes a cron job, never imports a workflow entry module, never connects to a pending MCP and never starts anything.",
        "A section that failed carries an `error` field instead of failing the whole call; secrets and upstream MCP commands, args, env, URLs and headers are never returned (the remote tunnel status carries its public URL, never its bearer token).",
        "Absolute paths are included only with `full: true` (including skills pack and harness target paths); `daemon.tools.count` is the real registered-tool count, not `/health.registered`.",
        "Drivers are details of tool items, not separate catalogue items: `details.driverKey` is an opaque identifier with no matching `items[].key`, and `details.driver.supported` is false when the kind is not cli/http or its minimal dispatch config (`metadata.cli.bin` / `metadata.http.baseUrl`) is missing.",
      ],
    },
    self_inspect: {
      effect: "read",
      examples: [
        {
          label: "Inspect an agent manifest by its id",
          args: { agentId: "writer" },
          outcome: "Returns `{ agentPath, tools, routines }`, each item with `id` and `description`.",
        },
      ],
      returns: "`agentPath` and the declared `tools` and `routines`.",
      pitfalls: [
        "`agentId` is the `id` in the manifest's frontmatter; the file is looked up at `<workspace>/.agents/<agentId>/AGENT.md`, then at `<workspace>/.agentproto/agents/<agentId>/AGENT.md`.",
        "Only file and inline references are loaded; plain string or `ref` references come back as their identifier with a placeholder description.",
        "A missing manifest is an error with code `agent_not_found` that lists both paths tried.",
      ],
    },
    tool_calls_list: {
      effect: "read",
      examples: [
        {
          label: "What one session ran",
          args: { sessionId: "<session-id>", lastN: 20 },
          outcome: "Returns `{ records }`, oldest first, each with `tool`, `command`, `exitCode`, `isError`, `durationMs`, and the session's `harness` and `origin`.",
        },
        {
          label: "Latest calls across recent sessions, projected",
          args: { lastN: 100, fields: ["sessionId", "tool", "isError"] },
          outcome: "Returns up to 100 records from recent command and agent sessions, keeping only those three keys.",
        },
      ],
      returns: "`records`, in time order, including `createdPrUrl` and `createdPrNumber` on a call that opened a PR.",
      pitfalls: [
        "`lastN` defaults to 50 and is capped at 500; a long `result` is cut to about 500 characters unless `full: true`.",
        "One log covers both `command_execute` calls and an agent's own tool calls (Bash, Read, Edit, ...); only the first has an `exitCode`.",
        "Without a session it reads only command and agent-cli sessions, newest first, and stops as soon as `lastN` records are collected.",
        "A session reference that is ambiguous is an error; one that is not found yields an empty list.",
      ],
    },
  },
})
