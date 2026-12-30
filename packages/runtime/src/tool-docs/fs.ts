import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `fs-tools.ts` (all six tools, path confinement, read windows,
 * pagination), `tool-envelope.ts` (page envelope).
 */
export const fsToolDoc = defineToolFamilyDoc({
  family: "fs",
  title: "Workspace files and directories",
  summary:
    "Read, write, stat, list and delete files inside the workspace over MCP, for clients that have no shell on the daemon's machine.",
  whenToUse: [
    "Reach files on the daemon's machine from a remote MCP client (a cloud agent through a tunnel, an IDE) that has no filesystem of its own.",
    "Read a large file in windows, or a binary file as base64.",
    "Create, overwrite or remove a file or directory under the workspace.",
  ],
  workflow: [
    "Call `directory_list` on a directory to see its entries (`[DIR]` or `[FILE]` per line), then `file_info` for a size or modification time.",
    "Call `file_read` with the path; add `offset` and `limit` to read a window of a big file.",
    "Call `file_write` to create or replace a file (parent directories are created), or `directory_create` for an empty directory.",
    "Call `file_delete` to remove a path.",
  ],
  cliCommands: [],
  seeAlso: ["ap-run-command"],
  tools: {
    file_read: {
      effect: "read",
      examples: [
        {
          label: "Read a whole text file",
          args: { path: "README.md" },
          outcome: "Returns the file body as plain text.",
        },
        {
          label: "Read lines 100 to 199 of a long file",
          args: { path: "logs/build.log", offset: 100, limit: 100 },
          outcome: "Returns `{ content, truncated, offset, returned, total }`, counted in lines.",
        },
        {
          label: "Read a binary file in a 64 KiB window",
          args: { path: "assets/logo.png", encoding: "base64", offset: 0, limit: 65536 },
          outcome: "Returns `{ content, truncated, offset, returned, total }` where `content` is base64 and the counts are in bytes.",
        },
      ],
      returns: "Plain text when neither `offset` nor `limit` is given; otherwise a JSON window with `truncated` (more remains) and `total`.",
      pitfalls: [
        "In an agentproto home only the folders and records named in `docs/reference/protected-files.md` are read: elsewhere the call is refused with `no tool reads or copies it`.",
        "`offset` and `limit` count lines for `utf8` and bytes for `base64`.",
        "Reading a binary file as `utf8` replaces invalid bytes and corrupts the content: pass `encoding: \"base64\"`.",
        "With no `offset` or `limit` the whole file is read in one call; use a window for big files.",
        "A path outside the workspace, or in a part of the tree the caller's node scope hides, is refused or reported as missing.",
      ],
    },
    file_write: {
      effect: "write",
      examples: [
        {
          label: "Create a file in a new directory",
          args: { path: "notes/todo.md", content: "- first item\n" },
          outcome: "Creates `notes/` if needed, writes the file as UTF-8 and returns `ok`.",
        },
      ],
      returns: "The text `ok`.",
      pitfalls: [
        "An existing file is overwritten without a prompt or a backup.",
        "In an agentproto home, only `app-data/`, `app-state/`, `runs/`, `worktrees/` and an app's `apps/<slug>/data` are written, never a run's `journal.json` or an app's `events.jsonl` ledger: `no tool writes there` (see `docs/reference/protected-files.md`).",
        "Content is written as UTF-8 text only: there is no base64 mode for writing.",
        "In an app-spawned session the path must fall in a writable zone of the app boundary; relative paths resolve against the app directory, not the workspace.",
      ],
    },
    directory_list: {
      effect: "read",
      examples: [
        {
          label: "List the workspace root",
          args: {},
          outcome: "Returns one line per entry: `[DIR]  src` or `[FILE] package.json`.",
        },
        {
          label: "List a big directory page by page",
          args: { path: "packages", limit: 50 },
          outcome: "Returns `{ items, nextCursor?, total }` with at most 50 lines; pass `nextCursor` as `cursor` for the next page.",
        },
      ],
      returns: "Newline-joined entries without paging parameters; `{ items, nextCursor, total }` with `limit` or `cursor`.",
      pitfalls: [
        "Without `limit` or `cursor` every entry is returned; with them `limit` is capped at 200.",
        "Entries come in the filesystem's own order and are not recursive; only `[DIR]` and `[FILE]` exist, so a symbolic link is listed as `[FILE]`.",
      ],
    },
    file_info: {
      pitfalls: ["In an agentproto home only the folders and records named in `docs/reference/protected-files.md` are read: elsewhere the call is refused with `no tool reads or copies it`."],
      effect: "read",
      examples: [
        {
          label: "Stat a file",
          args: { path: "package.json" },
          outcome: "Returns `{ name, path, type, size, modified, created }` with ISO timestamps and `type` of `file` or `directory`.",
        },
      ],
      returns: "`type`, `size` in bytes, and `modified` / `created` timestamps.",
    },
    directory_create: {
      effect: "write",
      examples: [
        {
          label: "Create nested directories",
          args: { path: "build/output/reports" },
          outcome: "Creates every missing level and returns `ok`; an existing directory is not an error.",
        },
      ],
      returns: "The text `ok`.",
      pitfalls: ["In an agentproto home, only `app-data/`, `app-state/`, `runs/`, `worktrees/` and an app's `apps/<slug>/data` are written, never a run's `journal.json` or an app's `events.jsonl` ledger: `no tool writes there` (see `docs/reference/protected-files.md`)."],
    },
    file_delete: {
      effect: "write",
      examples: [
        {
          label: "Delete one file",
          args: { path: "notes/todo.md" },
          outcome: "Removes the file and returns `ok`.",
        },
      ],
      returns: "The text `ok`, also when the path did not exist.",
      pitfalls: [
        "A directory is deleted recursively, with everything in it, and a missing path is not an error.",
        "There is no trash and no confirmation: check the path with `directory_list` first.",
        "In an agentproto home, only `app-data/`, `app-state/`, `runs/`, `worktrees/` and an app's `apps/<slug>/data` are written, never a run's `journal.json` or an app's `events.jsonl` ledger: `no tool writes there` (see `docs/reference/protected-files.md`). A folder that holds a secret, a record or a run's journal is not removed, nor any folder above it.",
      ],
    },
  },
})
