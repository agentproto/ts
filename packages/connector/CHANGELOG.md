# @agentproto/connector

## 0.2.0

### Minor Changes

- b994fab: Open MCP library: `agentproto mcp search <words>` looks in the official MCP registry (exported as `@agentproto/runtime/mcp-library`), ranks the results, and tests the best ones from this machine before showing them, to public addresses only, with no registration, no token and never the search words. `agentproto mcp add --read-only` allows only the actions the server declares read-only at that moment, and refuses a server that lists an action named with a pattern character. `agentproto mcp add` now needs an interactive terminal, with or without `--read-only`. `public-fetch` can now POST. `ExternalConnectorMcp` gains an optional `transport` ("http" or "sse"). The check also refuses a process started by the daemon, even on a terminal, because that is not a person; `mcp add-local`, `mcp login --url` when it would create an import, `mcp login --allow-tool` (which now names the actions it adds), `mcp mount-default`, and `settings import` of a bundle that adds an MCP server or sets what sessions run or mount or who approves (capability bundles, the browser import, `daemonMount`, `acpAgents`, `approvals`, `sudo`) follow the same rule. The `settings import` plan now names each address, program and key it adds.

### Patch Changes

- Updated dependencies [b65741a]
  - @agentproto/provider-kit@0.9.1
  - @agentproto/secrets@2.7.1

## 0.1.40

### Patch Changes

- Updated dependencies [02533bd]
- Updated dependencies [86a79f0]
  - @agentproto/secrets@2.7.0

## 0.1.39

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/secrets@2.6.4

## 0.1.38

### Patch Changes

- Updated dependencies [053219d]
  - @agentproto/provider-kit@0.9.0
  - @agentproto/secrets@2.6.3

## 0.1.37

### Patch Changes

- @agentproto/secrets@2.6.2

## 0.1.36

### Patch Changes

- @agentproto/secrets@2.6.1

## 0.1.35

### Patch Changes

- Updated dependencies [5afa66e]
  - @agentproto/secrets@2.6.0

## 0.1.34

### Patch Changes

- Updated dependencies [3852d25]
- Updated dependencies [386d931]
- Updated dependencies [9b14e0b]
  - @agentproto/provider-kit@0.8.0
  - @agentproto/secrets@2.5.1

## 0.1.33

### Patch Changes

- Updated dependencies [63a5f77]
- Updated dependencies [ba7ad47]
  - @agentproto/secrets@2.5.0

## 0.1.32

### Patch Changes

- Updated dependencies [4615d68]
- Updated dependencies [56b04d6]
  - @agentproto/secrets@2.4.0

## 0.1.31

### Patch Changes

- @agentproto/secrets@2.3.2

## 0.1.30

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/provider-kit@0.7.2
  - @agentproto/secrets@2.3.1

## 0.1.29

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [84d8f26]
- Updated dependencies [d4fc593]
  - @agentproto/secrets@2.3.0
  - @agentproto/provider-kit@0.7.1

## 0.1.28

### Patch Changes

- @agentproto/secrets@2.2.4

## 0.1.27

### Patch Changes

- @agentproto/secrets@2.2.3

## 0.1.26

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- Updated dependencies [765660d]
- Updated dependencies [1741e68]
- Updated dependencies [5b792bc]
- Updated dependencies [89258dd]
  - @agentproto/provider-kit@0.7.0
  - @agentproto/secrets@2.2.2

## 0.1.25

### Patch Changes

- @agentproto/secrets@2.2.1

## 0.1.24

### Patch Changes

- Updated dependencies [3f90a9d]
  - @agentproto/provider-kit@0.6.0

## 0.1.23

### Patch Changes

- Updated dependencies [d3dd524]
- Updated dependencies [76003b9]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
  - @agentproto/secrets@2.2.0
  - @agentproto/provider-kit@0.5.0

## 0.1.22

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/provider-kit@0.4.7
  - @agentproto/secrets@2.1.1

## 0.1.21

### Patch Changes

- Updated dependencies [bb711b8]
- Updated dependencies [bb711b8]
  - @agentproto/secrets@2.1.0

## 0.1.20

### Patch Changes

- Updated dependencies [24f1cf5]
  - @agentproto/secrets@2.0.2

## 0.1.19

### Patch Changes

- @agentproto/secrets@2.0.1

## 0.1.18

### Patch Changes

- Updated dependencies [fdaaf7d]
- Updated dependencies [fdaaf7d]
  - @agentproto/secrets@2.0.0

## 0.1.17

### Patch Changes

- Updated dependencies [38b5538]
- Updated dependencies [5787677]
  - @agentproto/secrets@1.3.0

## 0.1.16

### Patch Changes

- @agentproto/secrets@1.2.1

## 0.1.15

### Patch Changes

- Updated dependencies [a68d1d6]
  - @agentproto/secrets@1.2.0

## 0.1.14

### Patch Changes

- Updated dependencies [88f2836]
  - @agentproto/provider-kit@0.4.6
  - @agentproto/secrets@1.1.1

## 0.1.13

### Patch Changes

- Updated dependencies [332aebf]
  - @agentproto/secrets@1.1.0

## 0.1.12

### Patch Changes

- Updated dependencies [476b1ca]
- Updated dependencies [f70d919]
- Updated dependencies [5f0f9d1]
- Updated dependencies [ef9f57e]
  - @agentproto/secrets@1.0.0

## 0.1.11

### Patch Changes

- Updated dependencies [f30c959]
  - @agentproto/provider-kit@0.4.5

## 0.1.10

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/provider-kit@0.4.4
  - @agentproto/secrets@0.2.6

## 0.1.9

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/provider-kit@0.4.3
  - @agentproto/secrets@0.2.5

## 0.1.8

### Patch Changes

- f0c51a7: Weekly dependency bump: update 9 minor/patch dependencies to latest versions.
  - @anthropic-ai/claude-agent-sdk 0.3.241 → 0.3.251
  - @ast-grep/napi 0.45.2 → 0.45.3
  - @earendil-works/pi-tui 0.84.2 → 0.84.4
  - @tanstack/react-query 5.102.2 → 5.102.8
  - @testing-library/react 16.3.2 → 16.3.3
  - e2b 2.45.0 → 2.46.1
  - tsx 4.23.12 → 4.23.13
  - turbo 2.10.11 → 2.10.12
  - zod 4.4.3 → 4.5.4

  No code changes; pnpm-lock.yaml updated to reflect new dependency versions.

- Updated dependencies [f0c51a7]
  - @agentproto/provider-kit@0.4.2
  - @agentproto/secrets@0.2.4

## 0.1.7

### Patch Changes

- Updated dependencies [76f2c78]
- Updated dependencies [e3ad769]
  - @agentproto/secrets@0.2.3

## 0.1.6

### Patch Changes

- Updated dependencies [c1399f3]
  - @agentproto/provider-kit@0.4.1

## 0.1.5

### Patch Changes

- Updated dependencies [f3b54ad]
  - @agentproto/provider-kit@0.4.0
  - @agentproto/secrets@0.2.2

## 0.1.4

### Patch Changes

- @agentproto/secrets@0.2.1

## 0.1.3

### Patch Changes

- Updated dependencies [2f8ba2d]
  - @agentproto/provider-kit@0.3.0

## 0.1.2

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- 276dceb: Add README documenting ConnectorMcpDescriptor kinds and guards
- Updated dependencies [7b53b8c]
- Updated dependencies [6d4aa4b]
- Updated dependencies [60792f1]
- Updated dependencies [8a4d5d5]
- Updated dependencies [3639abd]
  - @agentproto/provider-kit@0.2.1
  - @agentproto/secrets@0.2.0

## 0.1.1

### Patch Changes

- b77a552: Rename adapter-kit → provider-kit; add adapter-kit@0.2.0 compatibility shim
- Updated dependencies [fe13f4e]
- Updated dependencies [829a6c0]
- Updated dependencies [b77a552]
- Updated dependencies [6a0d8fe]
- Updated dependencies [e94757d]
  - @agentproto/secrets@0.1.0
  - @agentproto/provider-kit@0.2.0

## 0.1.0

### Minor Changes

- 0cca2cd: Add @agentproto/connector — ConnectorMcpDescriptor discriminated union, type guards, and Zod schema

### Patch Changes

- Updated dependencies [250f474]
- Updated dependencies [0d3b8f9]
- Updated dependencies [7fec1bc]
- Updated dependencies [4b2c9ec]
  - @agentproto/adapter-kit@0.1.0
