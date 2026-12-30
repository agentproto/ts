# What the daemon's tools are kept away from

In an agentproto home (`~/.agentproto`, or `$AGENTPROTO_HOME`; the default home
is covered too), **what is not named open is closed**, whether or not this
version knows it: copies, backups and files added later included.

## Writing

Only below these folders of a home:

- `app-data/`, `app-state/`: the apps' data and state;
- `workspaces/`, `worktrees/`, `runs/`: the places work is done in;
- the `data/` folders of the apps installed in `apps/` (an app installed before
  it had a data dir keeps its data there).

No file directly in a home is written, and no other folder.

## Reading and copying

A **file directly in a home** is read only if it is one of `apps.json`,
`workspaces.json`, `cron-jobs.json`, `routine-jobs.json`, `policies.json`.

A **folder** of a home is read unless its name is, or starts with, one of
`adapter-config`, `backup`, `browser`, `bureau`, `camofox`, `chrome-`,
`daemons`, `entitlements`, `keychain-`, `keys`, `mcp-credentials`, `mcp-mrtr`,
`reach`, `secrets`, `upgrade-backup`, or contains `-creds`.

A workspace or a worktree inside a home, under the folders above, works in full.

## Which tools

Writing: `file_write`, `file_delete`, `directory_create`,
`app_data_write`, `app_data_purge`, the data dir of `app_install`, `app_apply`
and `app_data_relocate`, `review_export`, `workflow_publish`, and the doctype
verbs (`create_*`, `update_*`, `delete_*`). The refusal says
`no tool writes there`.

Reading or copying: `file_read`, `file_info`, `app_data_read`,
`app_external_read`, `session_artifact_add`, `skill_import`, the attachments of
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

`worktree_gc` keeps a worktree that holds one of the named files, or a home.

## What this stops that used to work

- Reading `config.json` with the file tools: use `config_get`. Changing it:
  `config_set` (which refuses the keys that are the operator's) or
  `agentproto config` in a terminal.
- Reading auth profiles or imported MCP servers as files: use
  `auth_profile_list` and `mcp_imported_list`.
- Reading any other file directly in a home, the daemon's logs there included,
  and anything in the closed folders: other sessions' harness folders, a public
  key kept under `keys/`.
- Writing anywhere else in a home, with the file tools or by placing there a
  workspace, an app's data dir (`apps.dataRoot`), a `review_export` or a new
  manifest: `~/.agentproto/tools`, `drivers`, `workflows` or `memory` as
  folders among them.
- Using a folder that holds a secret (a home folder, say) as an app folder, a
  skill to import, or an artifact to add.

## Limit

This binds the daemon's tools, not the disk. **Any program with a terminal,
running as the same user, reads and edits these files**: `command_execute`,
`terminal_start`, an agent session with its own shell or file tools, or an
imported MCP server. Keeping such a program out needs a sandbox that cannot
read them.

A link to a secret deep inside a folder taken whole (a skill to import) is not
looked for, nor is a hard link to a file this version does not name, nor where
an unnamed link of a home to a folder leads. The file tools can also write a
shell start-up file, where the workspace contains one, which later gets a
program run for someone else.
