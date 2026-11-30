---
"@agentproto/app": minor
"@agentproto/cli": minor
---

`agentproto app pack` now refuses to package internal working notes and operator-defined names. In `--release` mode a file named like working notes (`*BRIEF*.md`, `HANDOFF*.md`, `WORKLOG*`, `SCRATCH*`, `CLAUDE.md`, `.claude/`) fails the pack. A new `--deny-file <rules.json>` option (or `AGENTPROTO_PACK_DENY_FILE`) takes `{"paths": [globs], "content": [regular expressions]}`, kept outside the app, and fails the pack when a file to ship matches a path glob or when its name or text matches a content pattern; with `--entry` the catalog metadata is checked against the content patterns too. The error lists every offending file and the rule, never the matched text. `@agentproto/app` exports `readDenyRules`, `findPackDenyViolations`, `assertNoPackDenyViolations`, `RELEASE_FORBIDDEN_PATHS` and the `forbidden-content` / `invalid-deny-rules` error codes.
