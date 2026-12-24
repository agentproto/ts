# Fake mail server (test only)

`fake-mail-server.mjs` is a dependency-free MCP server over stdio. It mimics the mailbox connector contract
(`mailbox_*`, `messaging_*`) on invented data from `fixtures/mailbox.json`; state lives in memory.
Test-only extras: `fake_mutation_journal` (mutation log) and `fake_clock_advance` (expire plans).

To use it from a throwaway daemon, start the daemon with its own `AGENTPROTO_APP_DATA_ROOT` pointing at an
empty directory, then import the server as a stdio MCP server: command `node`, args
`["<path>/fake-mail-server.mjs"]`. Set `FAKE_MAIL_FIXTURE` to use another fixture file.
Query subset: `label:`, `-label:`, `category:`, `from:`, `is:unread|important|starred`, `in:inbox`, free words.
