# What the daemon's tools are kept away from

In an agentproto home (`~/.agentproto`, or `$AGENTPROTO_HOME`; the default home
is covered too), **what is not named open is closed**, whether or not this
version knows it: copies, backups and files added later included.

## Writing

Only below these folders of a home:

- `app-data/`, `app-state/`: the apps' data and state;
- `worktrees/`, `runs/`: the places work is done in;
- the data folder of an app installed in `apps/`: `apps/<slug>/data`, and its
  `data.migrated-*` and `data.rolled-back-*` (an app installed before it had a
  data dir keeps its data there).

No file directly in a home is written, and no other folder. Two files below the
open folders are not written either, nor the older place of the second:

- `runs/<id>/journal.json`, which a retry replays. What holds one is not removed
  or moved.
- `app-state/…/<app>/events.jsonl`, an app's ledger: only `app_state_append` and
  the runner append to it. The ledger can be removed or moved with its folder,
  not rewritten in place.

An app without a state dir keeps its ledger at `<data dir>/state/events.jsonl`.
That place is closed in the same way only below `app-data/` of a home, at any
depth, not for a data dir anywhere else. So an app cannot keep a file of its own
at those names: the name `events.jsonl` is closed at any depth from there down.
The event ledger is a history, never a proof of an approval.

An app's data dir is never in `runs/` or `app-state/`. The rule is per home:
it is about each home's own folders, and the innermost home a path lies in
decides. A daemon home placed inside another home's writable folder keeps its own
`app-data`.

When a daemon has its own home, the audit at boot of its default data dir does
not report a default home or user home that is itself a link, nor a link of the
default home leading into this daemon's `app-data`: for that check, the audit
does not read the default home, unless `app-data` is a link or the daemon's home
lies in the default one. Each write is still checked against both homes.

## Reading and copying

A **file directly in a home** is read only if it is one of `apps.json`,
`workspaces.json`, `cron-jobs.json`, `routine-jobs.json`, `policies.json`.

Below a **folder** of a home, only these are read: `agents`, `app-data`, `app-state`,
`apps`, `branch-gc`, `installed-releases`, `packs`, `plans`, `reports`,
`review-packs`, `reviews`, `roles`, `runs`, `scratch`, `skills`, `user-skills`,
`workflow-runs`, `workflows`, `worktrees`.

A worktree inside a home, under the folders above, works in full.

## Which tools

Writing: `file_write`, `file_delete`, `directory_create`,
`app_data_write`, `app_data_purge`, the data dir of `app_install`, `app_apply`
and `app_data_relocate`, `app_state_append`, `review_export`, `workflow_publish`, and the doctype
verbs (`create_*`, `update_*`, `delete_*`). The refusal says
`no tool writes there`.

Reading or copying: `file_read`, `file_info`, `app_data_read`,
`app_external_read`, `app_state_get`, `session_artifact_add` (its `sourcePath`),
`skill_import`, `workflow_run_file`'s `path`, the `AGENT.md` of a spawn, the attachments of
`transmit_message`, `batch_submit`'s `requestsFile`, the policy, manifest and
rubric files of the review and decision tools, `branch_gc_restore`'s log, the
packaged app or licence file of `app_install`, the app folder of `app_install`,
`app_apply`, `app_provision` and `app_install_plan`, and the doctype verbs
`load_*`, `list_*` and `resolve_*`. The refusal says
`no tool reads or copies it`. `directory_list` and the other listings still
answer with names.

A folder that **contains** a secret or a record this version names, or a link
the way to one goes through, is refused too where the whole folder is taken: removed, moved, filled,
copied or served as an app.

Paths are compared by where they lead: symbolic links and `..` are followed,
existing files are matched by their identity on disk (another spelling, a hard
link), and a name that does not exist yet is compared without case.

Where a home links one of its entries elsewhere, what it leads to is judged as
the plain folder of that name, for reading and writing, by either way to it; a
closed verdict wins over an open one. A link that leads to a home or above one is
not followed in this way.

`worktree_gc` keeps a worktree that holds one of the named files, or a home.

## What this stops that used to work

- Reading `config.json` with the file tools: use `config_get`. Changing it:
  `config_set` (which refuses the keys that are the operator's) or
  `agentproto config` in a terminal.
- Reading auth profiles or imported MCP servers as files: use
  `auth_profile_list` and `mcp_imported_list`.
- Reading any other file directly in a home, or below any folder not listed
  above: transcripts, conversations and logs (they have their own tools), the
  workspace store (`workspaces/`), `tools/`, `drivers/`, `memory/`.
- Writing anywhere else in a home, with the file tools or by placing there a
  workspace, an app's data dir (`apps.dataRoot`, `apps.stateRoot`), a
  `review_export` or a new manifest.
- Using a folder that holds a secret (a home folder, say) as an app folder, a
  skill to import, or an artifact to add.
- Writing with the daemon's tools in a checkout that a `skills`, `agents`,
  `packs`, `workflows` or `roles` folder of a home is linked to: the linked
  folder of the checkout is read only.
- Reaching what a home links a name that is not open to, and taking whole a
  folder that holds it.

## Limit

This binds the daemon's tools, not the disk. **Any program with a terminal,
running as the same user, reads and edits these files**: `command_execute`,
`terminal_start`, an agent session with its own shell or file tools, or an
imported MCP server. Keeping such a program out needs a sandbox that cannot
read them.

A link to a secret deep inside a folder taken whole (a skill to import) is not
looked for, nor is a hard link to a file this version does not name, nor a link
below the first level of a home. The file tools can also write a
shell start-up file, where the workspace contains one, which later gets a
program run for someone else.
