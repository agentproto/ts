# @agentproto/collect-cli

## 0.1.5

### Patch Changes

- Updated dependencies [7ec879f]
  - @agentproto/collect@0.2.4

## 0.1.4

### Patch Changes

- Updated dependencies [16f9746]
  - @agentproto/collect@0.2.3

## 0.1.3

### Patch Changes

- Updated dependencies [f5b9528]
  - @agentproto/collect@0.2.2

## 0.1.2

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/collect@0.2.1

## 0.1.1

### Patch Changes

- cb549ec: Add hackernews and reddit connectors to the shipped collect set. `reddit` reads the hot listing of a subreddit through a connected browser session (the listing JSON from the page first, the rendered listing as the fallback, upvote ratio kept when the listing exposes it) and declares its reddit.com session so `collect doctor` reports it. `hackernews` searches the public API and reads each submission's article (in the `web` connector's item shape) and the submitter's karma.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [cb549ec]
- Updated dependencies [d4fc593]
  - @agentproto/collect@0.2.0

## 0.1.0

### Minor Changes

- 4cb2fa9: Add web connector to read articles by URL, registered in the CLI
- 11df6f4: feat(collect): add MCP browser transport, CLI flags and session checks
- a245190: collect-cli: add the collect binary with run, resume, export and reparse commands. collect: the api transport can be a per-connector factory, secrets resolved during a run are redacted from stored run logs and events, raw index entries record their task id, the run record keeps connector module paths, and an abort grace period bounds cleanup when a connector never settles

### Patch Changes

- Updated dependencies [786cfc3]
- Updated dependencies [4cb2fa9]
- Updated dependencies [ee96b17]
- Updated dependencies [f1b8167]
- Updated dependencies [15dba05]
- Updated dependencies [11df6f4]
- Updated dependencies [b47b12a]
- Updated dependencies [a245190]
- Updated dependencies [f5948de]
  - @agentproto/collect@0.1.0
