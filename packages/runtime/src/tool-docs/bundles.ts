import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `session-tools.ts` (bundle_list, bundle_create, bundle_update,
 * bundle_delete), `bundles.ts` (store, built-in browser bundle).
 */
export const bundlesToolDoc = defineToolFamilyDoc({
  family: "bundles",
  title: "Capability bundles: named sets of imported MCPs and skills",
  summary:
    "Save a named set of imported MCP servers, tool filters and skills, then attach it to any harness in one `agent_start({ bundles })` call.",
  whenToUse: [
    "Give a spawned agent the same set of imported MCPs and skills every time without repeating the list.",
    "Limit an imported MCP to some of its tools for one kind of task.",
    "Find out why a bundle is skipped at spawn (`dangling` import).",
    "Find which bundle serves a capability (`bundle_list { capability }`).",
  ],
  workflow: [
    "Import the MCP servers first (`mcp_import`, listed by `mcp_imported_list`); a bundle can only name existing import ids.",
    "Create the bundle with `bundle_create`, then check it with `bundle_list`: `dangling` shows imports that were removed since.",
    "Record what the bundle is for in `provides` (`{ capability, access }`), then find it again with `bundle_list { capability }` instead of guessing ids.",
    "Spawn with `agent_start` and `bundles: [<id>]`; adjust later with `bundle_update`, retire with `bundle_delete`.",
  ],
  cliCommands: [],
  seeAlso: ["presets", "ap-import-mcp"],
  tools: {
    bundle_list: {
      effect: "read",
      examples: [
        {
          label: "Every bundle",
          args: {},
          outcome: "Returns `{ bundles }`; each row carries its definition plus a freshly computed `dangling` array.",
        },
        {
          label: "Only the bundles that provide a capability",
          args: { capability: "mail" },
          outcome: "The bundles whose `provides` names `mail`, at any access level.",
        },
      ],
      returns: "`bundles[].id` (the value for `agent_start.bundles`), `provides`, and `dangling`.",
      pitfalls: [
        "A built-in `browser` bundle appears only when `defaults.browser.proxyImport` names an import, unless a bundle with that id is saved.",
        "A spawn that names a bundle with `dangling` imports skips those entries with a warning instead of failing.",
        "`capability` matches the bundle's own `provides` entries, case-insensitively; a bundle that declares none never matches, so an empty result means nobody labelled it yet, not that nothing serves it.",
        "A bundle in `bundles.json` that cannot be read is left out of the list but kept: its id stays taken (`bundle_delete` removes it). A file that cannot be read at all is never rewritten.",
      ],
    },
    bundle_create: {
      effect: "write",
      examples: [
        {
          label: "A research bundle limited to read-style tools",
          args: {
            id: "research",
            label: "Research",
            mcpImports: ["docs-search"],
            toolFilters: { "docs-search": { allow: ["search_*", "get_page"], deny: ["delete_*"] } },
            skills: ["ap-import-mcp"],
          },
          outcome: "Returns the stored bundle.",
        },
        {
          label: "A read-only mail bundle that says what it provides",
          args: {
            id: "mail-read",
            label: "Mail (read-only)",
            mcpImports: ["mail-server"],
            provides: [{ capability: "mail", access: "read" }],
          },
          outcome: "Returns the stored bundle; `bundle_list { capability: \"mail\" }` now finds it.",
        },
        {
          label: "Mount every import and the daemon's own MCP",
          args: { id: "everything", label: "Everything", mcpImports: "*", includeDaemon: true },
          outcome: "Returns the stored bundle; `*` is resolved at spawn time.",
        },
      ],
      returns: "The bundle as stored.",
      pitfalls: [
        "Fails when `id` exists (use `bundle_update`) or when `mcpImports` names an id missing from `mcp_imported_list`. `id` is lowercase kebab-case.",
        "`\"*\"` mounts every import present at spawn time and can flood the agent's tool list.",
        "In `toolFilters` each key must also be in `mcpImports`; entries are exact names or `*` patterns, `deny` wins, and `allow` must be non-empty when present.",
        "`provides` is metadata: `{ capability, access }` with `access` one of `read`, `write`, `approve`, and one entry per capability (`mail` twice is refused). Nothing is gated on it — the bundle's `toolFilters` still decide what an agent can call.",
      ],
    },
    bundle_update: {
      effect: "write",
      examples: [
        {
          label: "Replace the skills and clear the filters",
          args: { id: "research", skills: ["ap-import-mcp", "ap-review"], toolFilters: {} },
          outcome: "Returns the updated bundle; other fields are untouched.",
        },
      ],
      returns: "The updated bundle.",
      pitfalls: [
        "Arrays and `toolFilters` are replaced wholesale, not merged: resend the full list you want.",
        "Fails when the id does not exist, or when the merged `mcpImports` names a missing import.",
      ],
    },
    bundle_delete: {
      effect: "write",
      examples: [
        {
          label: "Delete a bundle",
          args: { id: "research" },
          outcome: "Returns `{ deleted, id }`; `deleted` is false when nothing matched.",
        },
      ],
      returns: "`deleted`.",
      pitfalls: [
        "A later spawn that still names the id warns (suggesting close valid bundle ids) and runs without the bundle by default; with `agent_start.bundleValidation: \"strict\"` (or `defaults.spawn.bundleValidation`) the spawn is refused with `unknown_bundle`.",
      ],
    },
  },
})
