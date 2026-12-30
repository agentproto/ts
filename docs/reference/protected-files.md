# Files the daemon's tools are kept away from

Two lists, under the agentproto home (`~/.agentproto`, or `$AGENTPROTO_HOME`;
the default home is covered too).

## Secrets: never read, copied or written

| Path | What it is |
|---|---|
| `config.json` | the configuration: API keys, tokens, webhook secrets |
| `runtime.json`, `daemons/` | runtime records, each with a daemon's bearer token |
| `operator-credential`, `keys/`, `keychain-file/`, `keychain-dpapi/`, `entitlements/` | credentials, keys and licences |
| `auth-profiles.json`, `auth-providers.json`, `providers.json`, `*-creds/`, `mcp-credentials/`, `mcp-mrtr/` | provider accounts and their tokens |
| `identity.json`, `ingress-identity.json`, `pairings.json`, `device-access.json`, `join-tokens.json`, `hosts.json`, `reach/` | who this host is, and who may reach it |
| `session-credentials.json`, `adapter-config/` | sessions' tokens, and each session's harness folder |
| `imported-mcps.json`, `inbound-endpoints.json`, `notify.json`, `sentinel-feeds.json`, `sentinel-webhooks.json`, `tunnels.json` | connections and the secrets they carry |

## Records: read, never written

`access/`, `access.broken-*`, `logs/access-audit.jsonl`, `owner-opening/`,
`approvals/`, `app-device-grants.json`, `apps.json`, `workspaces.json`,
`policies.json`, `cron-jobs.json`, `routine-jobs.json`, `routine-consent.json`,
`command-guard/`, `shims/`, `anonymous-operator-state.json`,
`origin-as-token-state.json`, `config.json.lock`.

## Which tools

Writing (both lists): `file_write`, `file_delete`, `directory_create`,
`app_data_write`, `app_data_purge`, the data dir of `app_install`, `app_apply`
and `app_data_relocate`, `review_export`, `workflow_publish`, and the doctype
verbs (`create_*`, `update_*`, `delete_*`). The refusal says
`no tool writes there`.

Reading or copying (secrets): `file_read`, `file_info`, `app_data_read`,
`app_external_read`, `session_artifact_add`, `skill_import`, the attachments of
`transmit_message`, `batch_submit`'s `requestsFile`, the policy, manifest and
rubric files of the review and decision tools, `branch_gc_restore`'s log, the
packaged app or licence file of `app_install`, the app folder of `app_install`,
`app_apply`, `app_provision` and `app_install_plan`, and the doctype verbs
`load_*`, `list_*` and `resolve_*`. The refusal says
`no tool reads or copies it`. `directory_list` and the other listings still
answer with names.

A folder that **contains** one of these files, or a link the way to them goes
through, is refused too where the whole folder is taken: removed, moved, filled,
copied or served as an app.

Paths are compared by where they lead: symbolic links and `..` are followed,
existing files are matched by their identity on disk (another spelling, a hard
link), and a name that does not exist yet is compared without case.

`worktree_gc` keeps a worktree that holds one of these files.

## What this stops that used to work

- Reading `config.json` with the file tools: use `config_get`. Changing it:
  `config_set` (which refuses the keys that are the operator's) or
  `agentproto config` in a terminal.
- Reading auth profiles or imported MCP servers as files: use
  `auth_profile_list` and `mcp_imported_list`.
- Reading anything in `adapter-config/`, another session's harness folder, its
  memory and settings included.
- Reading a daemon's runtime record, or a public key kept under `keys/`.
- Editing `apps.json`, `workspaces.json`, `cron-jobs.json` and the like as
  files: use their own tools.
- Using a folder that holds a secret (a home folder, say) as an app folder, a
  skill to import, or an artifact to add.

## Limit

This binds the daemon's tools, not the disk. **Any program with a terminal,
running as the same user, reads and edits these files**: `command_execute`,
`terminal_start`, an agent session with its own shell or file tools, or an
imported MCP server. Keeping such a program out needs a sandbox that cannot
read them.

A link to a secret deep inside a folder taken whole (a skill to import) is not
looked for, nor is a hard link to a file inside a protected folder. The file
tools can also write a shell start-up file, where the workspace contains one,
which later gets a program run for someone else.
