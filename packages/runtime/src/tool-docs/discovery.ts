import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `session-tools/capabilities.ts` (the tool), `bundles.ts` (`provides`,
 * `readBundleRows`, `providedAccess`), `mcp/proxy.ts` (`listAliases` — the
 * server states) and `mcp-modern/skills.ts` (the catalogue the skill findings
 * come from, under the caller's own filter).
 */
export const discoveryToolDoc = defineToolFamilyDoc({
  family: "discovery",
  title: "Capability discovery",
  summary:
    "Find what on this daemon serves a need — the bundles that provide it, whether their servers are up, and the registry skills that relate — or learn what is missing to serve it.",
  whenToUse: [
    "A need is stated in plain language ('send this by mail') and no tool in the current list obviously answers it.",
    "You know a capability id and want the bundles that claim it, with their access level.",
    "You want to know whether the server a bundle mounts is connected before spawning a session with it.",
    "Nothing serves the need and you need the shortest path to connecting something.",
  ],
  workflow: [
    "Call `capability_discover {query}` with a capability id or a plain-language request; the answer is at most 10 findings.",
    "Read `findings[].kind`: `bundle` carries `capability`, `access`, `servers[]` and the `skills` it mounts; `skill` carries a registry skill id and its description.",
    "If `next` is present, nothing provides it: follow the steps it names (`mcp_discovered_list`, `mcp_import`, then `bundle_create` with `provides`, or `skill_import`).",
    "Then spawn with the bundle (`agent_start {bundles: [id]}`), or read a skill body with `skill_get {name}`.",
  ],
  cliCommands: [],
  seeAlso: ["bundles", "mcp-import", "skill-import"],
  tools: {
    capability_discover: {
      effect: "read",
      examples: [
        {
          label: "A capability id",
          args: { query: "mail" },
          outcome:
            "One `bundle` finding per bundle whose `provides` names `mail`, with its access level, the state of each imported server it mounts and the skills it carries.",
        },
        {
          label: "A plain-language request",
          args: { query: "prepare a reply to everyone" },
          outcome:
            "The same shape, matched on words against capability ids, bundle names and skill descriptions; the `mail-draft` kind of bundle is reached without naming it.",
        },
        {
          label: "Nothing serves it",
          args: { query: "translate" },
          outcome:
            "`findings: []` with a `next` field naming how to connect a server or import a skill; the answer never invents a provider.",
        },
      ],
      returns:
        "`query` (echoed), `findings` — per bundle `id`, `label`, `capability`, `access`, `matchedOn` (`capability`, `skill` or `name`), `mountsEveryImport` (true for `mcpImports: \"*\"`), `servers[]` (`import`, `state` one of `connected`/`error`/`pending`/`unknown`/`missing`, `toolCount`) and `skills`; per skill `id` and `description` — plus `total` and `truncated` (true past 10 findings) and, when no bundle claims the capability, `next`.",
      pitfalls: [
        "It is a shortlist, not a filter: `bundle_list {capability}` is the exact one, and `bundle_list` also pages.",
        "No tool definition is ever returned — only bundle ids, capability ids and skill names. Read one tool's arguments with `tool_help`.",
        "A server state of `missing` means the bundle names an import the daemon no longer has (`dangling`); a spawn with that bundle skips it with a warning.",
        "Skill findings obey the caller's own visibility, the same filter as the `/mcp` skills extension and `skill_get`: a skill this caller may not see is absent from the answer.",
        "Not available to a session of an app.",
      ],
    },
  },
})
