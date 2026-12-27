import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `session-tools.ts` (the five tools), `skill-imports.ts`
 * (registry, hash), `session-spawn.ts` (delivery at spawn),
 * `mcp-modern/skills.ts` (the catalog `skill_get` reads through).
 */
export const skillImportToolDoc = defineToolFamilyDoc({
  family: "skill-import",
  title: "Imported skills",
  summary:
    "Copy a skill folder into the daemon's curated set so spawned sessions can receive it, read one back, keep the copy in step with its source, and remove it.",
  whenToUse: [
    "A `SKILL.md` folder on disk should be delivered to the sessions you spawn.",
    "A skill already in the registry should be read by the current session, without spawning one that has it in its `skills`.",
    "The source of an imported skill changed and the daemon's copy must catch up.",
    "See which skills the daemon holds, or remove one.",
  ],
  workflow: [
    "Call `skill_import {path}` with the folder that holds `SKILL.md`; the entry's `id` defaults to the frontmatter `name`.",
    "Spawn a session with that id in its `skills` list (for example `agent_start {skills: [id]}`); on an adapter that delivers session skills the copy is placed in its config.",
    "To read one yourself, call `skill_get {name}` (SKILL.md and the annex list), then `skill_get {name, path}` for a file; no spawn needed.",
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
    skill_get: {
      effect: "read",
      examples: [
        {
          label: "Read a skill",
          args: { name: "code-review" },
          outcome: "Returns `{ name, description, text, files }` — the SKILL.md text and the annex files as `{path, size}`.",
        },
        {
          label: "Then one of its annex files",
          args: { name: "code-review", path: "references/checklist.md" },
          outcome: "Returns `{ name, path, mimeType, text }`; a binary file answers `{ binary: true }` with its mime type and no content.",
        },
      ],
      returns: "`text` (the whole file), and for SKILL.md the `files[].path` values `path` accepts.",
      pitfalls: [
        "It reads the daemon's copy under `~/.agentproto/skills`, not the source folder: an edit outside the registry shows up only after `skill_resync`.",
        "Visibility is the `/mcp` skills extension's, decided by the caller: a `write`/`approve` skill without the caller's `skill.<id>` opt-in is invisible, and a skill the caller's session is refused is invisible to it too. Either way the answer is the unknown-name error — the two cases cannot be told apart.",
        "Paths are confined to the skill folder: only the files listed in the answer can be read, and a path outside them is refused.",
        "Not available to a session of an app.",
      ],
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
