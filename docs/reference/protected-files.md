# Files no daemon tool writes

The daemon's tools never write, delete or move:

| Under the agentproto home (`~/.agentproto`, or `$AGENTPROTO_HOME`) | What it is |
|---|---|
| `access/` and everything below it | the access records, their copy, and the files `repair` put aside |
| `access.broken-*` | what `repair` moved out of the place of `access/` |
| `logs/access-audit.jsonl` | their journal |
| `config.json`, `config.json.lock` | the configuration and its lock |

This matters where a workspace contains the agentproto home (a home folder used
as the workspace): those files are inside it, and an agent's file tools would
otherwise reach them.

## Which tools

Every tool that writes at a path its caller chose: `file_write`, `file_delete`,
`directory_create`, `app_data_write`, `app_data_purge`, the data dir of
`app_install`, `app_apply` and `app_data_relocate`, `review_export`,
`workflow_publish`, and the doctype verbs (`create_*`, `update_*`, `delete_*`).
The refusal says `no tool writes there`.

Removing, moving or filling a folder that **contains** one of these files, or a
link the way to them goes through, is
refused too: deleting the agentproto home, or making it an app's data dir.

Paths are compared by where they lead: symbolic links and `..` are followed,
existing files are matched by their identity on disk (another spelling, a hard
link), and a name that does not exist yet is compared without case.

To change the configuration, use `config_set` (which refuses the keys that are
the operator's) or `agentproto config` in a terminal.

`worktree_gc` keeps a worktree that holds one of them.

## Limit

This binds the daemon's tools, not the disk. **Any program with a terminal,
running as the same user, can edit these files**: `command_execute`,
`terminal_start`, an agent session with its own shell or file tools, or an
imported MCP server. Keeping such a program out needs a sandbox that cannot
read them.

The file tools can also write files that later get a program run for someone else:
`imported-mcps.json` (an MCP server's command), a command shim, or a shell start-up
file, where the workspace contains them.
