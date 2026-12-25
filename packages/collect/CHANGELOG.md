# @agentproto/collect

## 0.2.4

### Patch Changes

- 7ec879f: `transport.waitFor` of the browser transport now ends with `empty` when the poll that was bounded by what was left of its deadline runs out, even if its timer fires just before the clock says the deadline is reached. It used to be reported as a `network` error in that one-millisecond window.

  A timeout of a step that runs before the poll's script (checking that the page is still ours, with the navigation timeout) stays a `network` error: only the script of the poll is recognised as the end of the wait.

## 0.2.3

### Patch Changes

- 16f9746: Sync documentation with the latest release: README and getting-started now describe harness CLI auto-install and interactive sign-in, credentials/auth docs document the Linux libsecret and keychain-file fallback, harness-upgrades and capability-matrix docs reflect the pinned `@opencode/cli` package, tool-modes docs list imported `<alias>/<tool>` targets, daemon docs describe PATH self-heal across platforms, and the collect README matches the new title-extraction order.

## 0.2.2

### Patch Changes

- f5b9528: The `web` connector now reads large pages in bounded chunks through the browser and reassembles them, so a page whose single `evaluate` result is capped by the host is no longer reported as `empty`. The item title now prefers `og:title`, then the JSON-LD headline, then the first `h1`, and only falls back to the live `<title>` (which some browser hosts decorate with a host prefix) as a last resort (AIP-#2955).

## 0.2.1

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.2.0

### Minor Changes

- cb549ec: Add hackernews and reddit connectors to the shipped collect set. `reddit` reads the hot listing of a subreddit through a connected browser session (the listing JSON from the page first, the rendered listing as the fallback, upvote ratio kept when the listing exposes it) and declares its reddit.com session so `collect doctor` reports it. `hackernews` searches the public API and reads each submission's article (in the `web` connector's item shape) and the submitter's karma.

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.1.0

### Minor Changes

- 786cfc3: add collect engine with connectors, transport fallback, resume, coverage
- 4cb2fa9: Add web connector to read articles by URL, registered in the CLI
- ee96b17: Add collect package: schemas, ids, canonical URL, text fingerprint
- f1b8167: Keep a skipped task's charge across resumes and add actor redo keys
- 15dba05: Add HTTP and API transports to the node entry
- 11df6f4: feat(collect): add MCP browser transport, CLI flags and session checks
- b47b12a: apply recipe sampling with bands, domain cap and seeded selection
- a245190: collect-cli: add the collect binary with run, resume, export and reparse commands. collect: the api transport can be a per-connector factory, secrets resolved during a run are redacted from stored run logs and events, raw index entries record their task id, the run record keeps connector module paths, and an abort grace period bounds cleanup when a connector never settles
- f5948de: add CollectStore port with memory and on-disk (node entry) stores
