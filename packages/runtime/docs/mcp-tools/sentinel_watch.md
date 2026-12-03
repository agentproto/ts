# sentinel_watch

Watch a subject — a GitHub PR/repo (default) or ANOTHER session's lifecycle —
and deliver matching events as a `system`/`notice` message into a session's
AIP-46 inbox.

Provide either `prUrl` (sugar: `https://github.com/o/r/pull/N` → subject
`github:o/r#N`, the default PR type set, and `until: subject_terminal`) or a
raw `subject`: a GitHub one (`github:o/r#N`, `github:o/r`) or `session:<id>` to
watch another session — woken on its turn-end, awaiting-input, or exit, with
the watch self-expiring once it exits.

Prefer this over `session_follow` for a single, known target that should
auto-expire on exit; prefer `session_follow` for a broad selector
(`all`/`cwdPrefix`) with coalesced digests across many sessions.

`sessionId` (the DELIVERY target) defaults to the calling session — watching a
subject that session already watches returns the existing sentinel
(`reused: true`, types unioned) instead of a duplicate.

`provider` picks the backend: `local-gh` (poll over the authenticated `gh` CLI,
zero infra), `webhook` (near-real-time push; needs a public daemon URL and a
`gh` token with `admin:repo_hook`), `agentpush` (hosted, durable across daemon
downtime) or `session` (in-process, for a `session:<id>` subject). Omitted for
a GitHub subject, it defaults to `agentpush` when set up, else `webhook` when a
stable public URL exists, else `local-gh`.
