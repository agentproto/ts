# @agentproto/adapter-antigravity

## 1.0.17

### Patch Changes

- Updated dependencies [9dfc93a]
- Updated dependencies [81e4ee5]
- Updated dependencies [8370638]
- Updated dependencies [efe3afa]
- Updated dependencies [f4bac7b]
- Updated dependencies [acecea5]
- Updated dependencies [b65741a]
- Updated dependencies [bc5b2d8]
- Updated dependencies [4f277bd]
- Updated dependencies [820f261]
- Updated dependencies [c96b589]
- Updated dependencies [4e6578a]
- Updated dependencies [e22e165]
  - @agentproto/harness@4.10.0
  - @agentproto/provider-kit@0.9.1

## 1.0.16

### Patch Changes

- Updated dependencies [86a79f0]
- Updated dependencies [0299a1a]
  - @agentproto/harness@4.9.0

## 1.0.15

### Patch Changes

- Updated dependencies [85b48b6]
- Updated dependencies [fae136d]
- Updated dependencies [d900260]
- Updated dependencies [632c447]
- Updated dependencies [16ee026]
  - @agentproto/harness@4.8.0

## 1.0.14

### Patch Changes

- Updated dependencies [dba8709]
- Updated dependencies [3287630]
- Updated dependencies [e060aed]
- Updated dependencies [f21f816]
- Updated dependencies [053219d]
- Updated dependencies [e47c53b]
- Updated dependencies [cf7e855]
- Updated dependencies [df8cc7a]
  - @agentproto/harness@4.7.0
  - @agentproto/provider-kit@0.9.0

## 1.0.13

### Patch Changes

- 237326c: Let an agent CLI declare read+write state directories (`confinedWritePaths`) granted on a sandbox-confined spawn, and declare the Antigravity state directory there so its language server can start under the Seatbelt profile.
- Updated dependencies [237326c]
- Updated dependencies [a86d48d]
- Updated dependencies [ee84c2d]
- Updated dependencies [1ad37c6]
- Updated dependencies [cb85f67]
- Updated dependencies [956923a]
- Updated dependencies [956923a]
- Updated dependencies [f6f924a]
- Updated dependencies [487d507]
- Updated dependencies [20706e9]
- Updated dependencies [76ee4ad]
- Updated dependencies [80acbf9]
- Updated dependencies [8c3fd6d]
- Updated dependencies [35fed47]
- Updated dependencies [0ed85a7]
- Updated dependencies [a5387e7]
- Updated dependencies [aacd032]
- Updated dependencies [e26a575]
  - @agentproto/harness@4.6.0

## 1.0.12

### Patch Changes

- @agentproto/harness@4.5.6

## 1.0.11

### Patch Changes

- @agentproto/harness@4.5.5

## 1.0.10

### Patch Changes

- Updated dependencies [44f0b6c]
- Updated dependencies [0a6d9f8]
- Updated dependencies [3de5698]
  - @agentproto/harness@4.5.4

## 1.0.9

### Patch Changes

- Updated dependencies [3852d25]
- Updated dependencies [4200dbc]
- Updated dependencies [386d931]
- Updated dependencies [9b14e0b]
  - @agentproto/provider-kit@0.8.0
  - @agentproto/harness@4.5.3

## 1.0.8

### Patch Changes

- Updated dependencies [6feca8c]
  - @agentproto/harness@4.5.2

## 1.0.7

### Patch Changes

- Updated dependencies [5a4953d]
  - @agentproto/harness@4.5.1

## 1.0.6

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [d257ebc]
- Updated dependencies [0223ee2]
- Updated dependencies [e84f1d2]
- Updated dependencies [ba0bee4]
  - @agentproto/harness@4.5.0
  - @agentproto/provider-kit@0.7.2

## 1.0.5

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [74b5f86]
- Updated dependencies [d4fc593]
  - @agentproto/harness@4.4.2
  - @agentproto/provider-kit@0.7.1

## 1.0.4

### Patch Changes

- @agentproto/harness@4.4.1

## 1.0.3

### Patch Changes

- Updated dependencies [724c77c]
- Updated dependencies [ad0fe72]
  - @agentproto/harness@4.4.0

## 1.0.2

### Patch Changes

- Updated dependencies [f4a1f64]
  - @agentproto/harness@4.3.0

## 1.0.1

### Patch Changes

- Updated dependencies [d33d2e4]
- Updated dependencies [468cbc4]
  - @agentproto/harness@4.2.0

## 1.0.0

### Major Changes

- d5c1494: Antigravity adapter: switch from the print/headless arm to the first-party ACP server (`agy acp`, agy >= 1.5.13). Drops the argv `model`/`effort`/`print_timeout` options, which `agy acp` does not accept. Gemini CLI is replaced by Antigravity: the gemini adapter and its catalog entry are marked deprecated, and first-run prefers antigravity.

### Patch Changes

- Updated dependencies [765660d]
- Updated dependencies [1741e68]
- Updated dependencies [5b792bc]
- Updated dependencies [d1b33fa]
- Updated dependencies [89258dd]
  - @agentproto/provider-kit@0.7.0
  - @agentproto/harness@4.1.0

## 0.3.15

### Patch Changes

- Updated dependencies [c6d6c8f]
- Updated dependencies [f001d73]
  - @agentproto/harness@4.0.0

## 0.3.14

### Patch Changes

- Updated dependencies [ae6751d]
  - @agentproto/harness@3.1.0

## 0.3.13

### Patch Changes

- @agentproto/harness@3.0.1

## 0.3.12

### Patch Changes

- c53688d: Remove the `defineAgentCli` export from `@agentproto/harness` (it aliased `defineHarness`; use `defineHarness`) and the `defineAgencyV2` export from `@agentproto/agency` (it aliased `defineAgency`; use `defineAgency`). The nine deprecated re-export shim packages are deleted from the repo; use their replacements (`provider-kit`, `agency`, `app`, `doctype`, `harness`, `inference-endpoint`, `bridge`, `pairing`, `processor`). The in-repo adapters and the CLI now call `defineHarness`; no behaviour change.
- Updated dependencies [68c476e]
- Updated dependencies [da71f8c]
- Updated dependencies [0e0fd10]
- Updated dependencies [c350f3a]
- Updated dependencies [c53688d]
- Updated dependencies [3f90a9d]
- Updated dependencies [f1dab61]
- Updated dependencies [dd134f4]
- Updated dependencies [c350f3a]
- Updated dependencies [30961a9]
- Updated dependencies [dd134f4]
- Updated dependencies [30961a9]
  - @agentproto/harness@3.0.0
  - @agentproto/provider-kit@0.6.0

## 0.3.11

### Patch Changes

- 7a90c4b: AIP-45 step 2 of 2: the runner formerly published as `@agentproto/driver-agent-cli` now ships as `@agentproto/harness` (on npm since 2.15.0). It gains `defineHarness`, an alias of `defineAgentCli` registered as the AIP-70 `harness/v1` entry, and `SPEC_NAME` is `harness/v1`.

  Users of the old session presets move to `@agentproto/session-presets`; users of `@agentproto/driver-agent-cli` move to `@agentproto/harness` (same API, `defineHarness` added). `@agentproto/driver-agent-cli` stays published as a deprecated shim that re-exports the harness package unchanged, so existing installs keep working.

  The switched dependents only rename their dependency and import specifiers, hence the patch bumps.

- Updated dependencies [7a90c4b]
- Updated dependencies [8d8c10c]
- Updated dependencies [84ac51b]
- Updated dependencies [76003b9]
  - @agentproto/harness@2.16.0
  - @agentproto/provider-kit@0.5.0

## 0.3.10

### Patch Changes

- Updated dependencies [c14b061]
  - @agentproto/driver-agent-cli@2.15.0

## 0.3.9

### Patch Changes

- Updated dependencies [b2593c3]
  - @agentproto/driver-agent-cli@2.14.0

## 0.3.8

### Patch Changes

- @agentproto/driver-agent-cli@2.13.3

## 0.3.7

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/driver-agent-cli@2.13.2
  - @agentproto/provider-kit@0.4.7

## 0.3.6

### Patch Changes

- Updated dependencies [a21b38b]
- Updated dependencies [6796022]
- Updated dependencies [c6ac536]
  - @agentproto/driver-agent-cli@2.13.1

## 0.3.5

### Patch Changes

- Updated dependencies [24f1cf5]
- Updated dependencies [5d2f4b3]
- Updated dependencies [e1a291b]
- Updated dependencies [c1e3dfd]
  - @agentproto/driver-agent-cli@2.13.0

## 0.3.4

### Patch Changes

- Updated dependencies [245ece0]
  - @agentproto/driver-agent-cli@2.12.0

## 0.3.3

### Patch Changes

- Updated dependencies [7eea847]
  - @agentproto/driver-agent-cli@2.11.0

## 0.3.2

### Patch Changes

- Updated dependencies [00fed67]
- Updated dependencies [c982376]
- Updated dependencies [00fed67]
  - @agentproto/driver-agent-cli@2.10.0

## 0.3.1

### Patch Changes

- Updated dependencies [4c9745d]
- Updated dependencies [91630ea]
  - @agentproto/driver-agent-cli@2.9.0

## 0.3.0

### Minor Changes

- 5787677: Declare own-login auth for copilot-cli, antigravity, mastracode-inprocess

### Patch Changes

- Updated dependencies [f4ac811]
- Updated dependencies [58d5a41]
  - @agentproto/driver-agent-cli@2.8.0

## 0.2.19

### Patch Changes

- @agentproto/driver-agent-cli@2.7.1

## 0.2.18

### Patch Changes

- Updated dependencies [a878968]
  - @agentproto/driver-agent-cli@2.7.0

## 0.2.17

### Patch Changes

- Updated dependencies [85051ab]
  - @agentproto/driver-agent-cli@2.6.4

## 0.2.16

### Patch Changes

- @agentproto/driver-agent-cli@2.6.3

## 0.2.15

### Patch Changes

- Updated dependencies [6bace2a]
  - @agentproto/driver-agent-cli@2.6.2

## 0.2.14

### Patch Changes

- Updated dependencies [3d9626a]
  - @agentproto/driver-agent-cli@2.6.1

## 0.2.13

### Patch Changes

- Updated dependencies [88f2836]
- Updated dependencies [6a1bedc]
  - @agentproto/provider-kit@0.4.6
  - @agentproto/driver-agent-cli@2.6.0

## 0.2.12

### Patch Changes

- Updated dependencies [9a5730d]
  - @agentproto/driver-agent-cli@2.5.1

## 0.2.11

### Patch Changes

- Updated dependencies [8c74864]
- Updated dependencies [dc87d79]
- Updated dependencies [583ee19]
- Updated dependencies [c9e8318]
  - @agentproto/driver-agent-cli@2.5.0

## 0.2.10

### Patch Changes

- Updated dependencies [f30c959]
  - @agentproto/provider-kit@0.4.5

## 0.2.9

### Patch Changes

- Updated dependencies [c27f0b8]
  - @agentproto/driver-agent-cli@2.4.4
  - @agentproto/provider-kit@0.4.4

## 0.2.8

### Patch Changes

- @agentproto/driver-agent-cli@2.4.3

## 0.2.7

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/driver-agent-cli@2.4.2
  - @agentproto/provider-kit@0.4.3

## 0.2.6

### Patch Changes

- @agentproto/driver-agent-cli@2.4.1
- @agentproto/provider-kit@0.4.2

## 0.2.5

### Patch Changes

- Updated dependencies [dfda0b1]
- Updated dependencies [f0c51a7]
- Updated dependencies [12bb9e8]
  - @agentproto/driver-agent-cli@2.4.0
  - @agentproto/provider-kit@0.4.2

## 0.2.4

### Patch Changes

- Updated dependencies [76f2c78]
- Updated dependencies [64088e0]
- Updated dependencies [e3ad769]
  - @agentproto/driver-agent-cli@2.3.1

## 0.2.3

### Patch Changes

- a30db02: Stamp source/discoverable fields on capability strategy results
- Updated dependencies [27a22ca]
- Updated dependencies [ce7cbb7]
- Updated dependencies [cbe11c2]
  - @agentproto/driver-agent-cli@2.3.0

## 0.2.2

### Patch Changes

- Updated dependencies [bf3407e]
- Updated dependencies [82ca9e6]
  - @agentproto/driver-agent-cli@2.2.2

## 0.2.1

### Patch Changes

- Updated dependencies [08bcd4a]
  - @agentproto/driver-agent-cli@2.2.1

## 0.2.0

### Minor Changes

- 3e187e5: Add Google Antigravity adapter and extend print-arm event mapper.
  - **New adapter: @agentproto/adapter-antigravity** — AIP-45 print/headless adapter for Google Antigravity's `agy` CLI (a multi-model coding agent supporting Gemini, Claude, GPT-OSS). Includes auth documentation (OS keyring + Google Sign-In), sandbox policy, and model/option configuration.
  - **Print-arm event mapper extension** — Added `antigravity-stream-json` event schema handler to support `agy`'s custom wire-event taxonomy (discriminated by `event` field, nested `conversation_id`, incremental `text_delta` fragments). The mapper handles text streaming, tool calls, tool errors, usage tracking, and session resumption via `--conversation <id>`. Supports single wire lines that fan out to multiple StreamEvents (e.g., a tool step's terminal DONE carries both call and result).
  - **Type safety** — Introduced `PrintEventSchema` type to union all supported event taxonomies; updated Zod schema validation to include `antigravity-stream-json`.
  - **Catalog entries** — Added antigravity to the CLI adapter catalog; also included two new ACP generic agents (Mistral Vibe, Kimi CLI) with their VS Code lettermark overrides.

### Patch Changes

- Updated dependencies [3e187e5]
- Updated dependencies [492240c]
  - @agentproto/driver-agent-cli@2.2.0
