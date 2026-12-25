import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `session-tools.ts` (the four tools), `skill-imports.ts`
 * (registry, hash), `session-spawn.ts` (delivery at spawn).
 */
export const skillImportToolDoc = defineToolFamilyDoc({
  family: "skill-import",
  title: "Imported skills",
  summary:
    "Copy a skill folder into the daemon's curated set so spawned sessions can receive it, keep the copy in step with its source, and remove it.",
  whenToUse: [
    "A `SKILL.md` folder on disk should be delivered to the sessions you spawn.",
    "The source of an imported skill changed and the daemon's copy must catch up.",
    "See which skills the daemon holds, or remove one.",
  ],
  workflow: [
    "Call `skill_import {path}` with the folder that holds `SKILL.md`; the entry's `id` defaults to the frontmatter `name`.",
    "Spawn a session with that id in its `skills` list (for example `agent_start {skills: [id]}`); on an adapter that delivers session skills the copy is placed in its config.",
    "After editing the source, call `skill_resync {id}`; `changed` says whether anything was copied.",
  ],
  cliCommands: [],
  seeAlso: ["mcp-import"],
  tools: {
    skill_import: {
      effect: "write",
      examples: [
        { label: "Import a skill folder", args: { path: "/path/to/skills/code-review" }, outcome: "Copies the folder to the daemon's skills directory and returns the entry (`id`, `alias`, `addedAt`, `sha`)." },
        { label: "Import under another name", args: { path: "/path/to/skills/code-review", alias: "review-helper" }, outcome: "Same, but the entry and its directory are named `review-helper`." },
      ],
      returns: "`id`, to pass in a spawn's `skills`, to `skill_resync` and to `skill_imported_remove`.",
      pitfalls: [
        "`path` is the folder that contains `SKILL.md`, not the file.",
        "`alias` must be a bare slug: lowercase letters and digits with single hyphens, at most 64 characters.",
        "`access` (`read`, `write`, `approve`) only governs the `/mcp` skills extension: a skill with no class counts as `read`, `read` is served to every caller, `write`/`approve` only to an agent that lists `skill.<id>` in the `allow` of its `{kind: mcp, server: agentproto}` tools item. `skill.<id>` entries never narrow or widen the agent's daemon tools (an item made only of them is neutral for tool admission). Re-import keeps the class; `access: null` clears it. Spawn delivery ignores it.",
        "The copy is a snapshot: it survives the source being moved or deleted, and it does not follow edits until `skill_resync`.",
        "Not available to a session of an app.",
      ],
    },
    skill_imported_list: {
      effect: "read",
      examples: [
        { label: "List imported skills", args: {}, outcome: "Compact entries `{id, alias, addedAt, sha}`." },
        { label: "With source paths", args: { full: true }, outcome: "Adds `sourcePath`." },
      ],
      returns: "`imports[].id`.",
    },
    skill_resync: {
      effect: "write",
      examples: [{ label: "Pick up edits", args: { id: "code-review" }, outcome: "Returns the entry with `changed: true` after a re-copy, `changed: false` when the content hash is unchanged." }],
      returns: "The entry, `changed`, and `warnings`.",
      pitfalls: ["A source folder that is gone is reported as a warning and the existing copy is kept; an unknown `id` is an error."],
    },
    skill_imported_remove: {
      effect: "write",
      examples: [{ label: "Remove a skill", args: { id: "code-review" }, outcome: "Deletes the entry and its copied folder; returns `{ok: true, id}`." }],
      returns: "`{ok, id}`.",
      pitfalls: ["Only the daemon's copy is deleted, never the source folder. An unknown `id` is an error."],
    },
  },
})
