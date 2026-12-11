# agentproto-vscode

## 0.26.13

### Patch Changes

- Fix the "Update now" flow: workspace update runs one `&&`-chained line with absolute paths derived from the daemon's entry (no relative path, no restart after a failed pull); the live daemon version is re-read before the prompt and on click (no false notification from a stale release-check cache); the npm update verifies the restarted daemon reports the new version and surfaces the real error otherwise.

## 0.26.12

### Patch Changes

- Updated dependencies [b61cd99]
- Updated dependencies [08accf2]
- Updated dependencies [1b325b8]
- Updated dependencies [608044c]
- Updated dependencies [bb19e82]
- Updated dependencies [7b1a81e]
- Updated dependencies [366c5ec]
- Updated dependencies [97919d1]
- Updated dependencies [b1a0a76]
- Updated dependencies [58f0d92]
- Updated dependencies [7b7be14]
- Updated dependencies [44a633a]
- Updated dependencies [6cebdc8]
- Updated dependencies [ddd99cb]
- Updated dependencies [31c4639]
- Updated dependencies [74b5f86]
- Updated dependencies [dac447f]
- Updated dependencies [7de42f8]
- Updated dependencies [b1ea1b1]
- Updated dependencies [3408fdd]
- Updated dependencies [f6b14da]
- Updated dependencies [5feac1d]
- Updated dependencies [2ec4813]
- Updated dependencies [617bfd1]
- Updated dependencies [dbf7e6c]
- Updated dependencies [b582f50]
- Updated dependencies [df5ca12]
- Updated dependencies [3f9493d]
- Updated dependencies [0d34d88]
- Updated dependencies [f6b14da]
- Updated dependencies [ec897c0]
- Updated dependencies [5866711]
- Updated dependencies [6693b03]
- Updated dependencies [e4d19b8]
- Updated dependencies [dfb8d88]
- Updated dependencies [a7e73ed]
- Updated dependencies [5a93e5f]
- Updated dependencies [70dbfd3]
- Updated dependencies [18be396]
- Updated dependencies [1bd6324]
- Updated dependencies [841f13d]
- Updated dependencies [3875165]
- Updated dependencies [d4fc593]
  - @agentproto/runtime@6.10.0
  - @agentproto/apps@0.28.5
  - @agentproto/mcp-app-host@0.2.1

## 0.26.11

### Patch Changes

- Updated dependencies [02d7179]
- Updated dependencies [3d8d109]
- Updated dependencies [4b307d0]
- Updated dependencies [e268e42]
  - @agentproto/runtime@6.9.0
  - @agentproto/apps@0.28.4

## 0.26.10

### Patch Changes

- Updated dependencies [ad0fe72]
- Updated dependencies [72e4161]
  - @agentproto/runtime@6.8.1

## 0.26.9

### Patch Changes

- Updated dependencies [4b635c3]
- Updated dependencies [f4a1f64]
- Updated dependencies [9cfd7d7]
- Updated dependencies [ad9125f]
- Updated dependencies [40a373d]
- Updated dependencies [325c582]
- Updated dependencies [2264d24]
- Updated dependencies [aeb89b8]
  - @agentproto/runtime@6.8.0
  - @agentproto/mcp-app-host@0.2.0
  - @agentproto/apps@0.28.3

## 0.26.8

### Patch Changes

- Updated dependencies [d2fd3f7]
- Updated dependencies [fd9d763]
- Updated dependencies [537e9ef]
- Updated dependencies [2bfef37]
- Updated dependencies [a0b38af]
- Updated dependencies [7d59984]
- Updated dependencies [d33d2e4]
- Updated dependencies [b693448]
- Updated dependencies [122f261]
- Updated dependencies [fa8ac3a]
- Updated dependencies [ac2fe63]
- Updated dependencies [2820bf8]
- Updated dependencies [fb21ae3]
- Updated dependencies [caeab2a]
- Updated dependencies [052d14d]
- Updated dependencies [79effa5]
- Updated dependencies [59d472c]
- Updated dependencies [4fbc59b]
- Updated dependencies [b844aaf]
- Updated dependencies [468cbc4]
- Updated dependencies [2f02013]
- Updated dependencies [7544250]
- Updated dependencies [840364d]
- Updated dependencies [b2524a0]
- Updated dependencies [550d39c]
- Updated dependencies [aca256a]
- Updated dependencies [1a11f25]
  - @agentproto/runtime@6.7.0
  - @agentproto/apps@0.28.2

## 0.26.7

### Patch Changes

- @agentproto/runtime@6.6.1

## 0.26.6

### Patch Changes

- Updated dependencies [a98623c]
- Updated dependencies [7bbbeee]
- Updated dependencies [48a0e38]
- Updated dependencies [8e61d2f]
  - @agentproto/apps@0.28.1
  - @agentproto/runtime@6.6.0
  - @agentproto/mcp-app-host@0.1.6

## 0.26.5

### Patch Changes

- 5b792bc: Covers the packages the PR's own changesets (`remove-private-names.md`, `voice-kit-turn-settings.md`) miss. Private product and repository names were scrubbed from comments, docs, changelogs, fixtures and tests in these packages; no runtime behavior changes (changelog/docs/test-only edits, plus the catalog-sync ledger key noted in the review).
- 693a4d1: The VS Code Apps view pages the daemon's MCP-only `app_list` with limit/cursor so a large installed-app registry no longer trips the daemon's MCP result cap and reads back as the `{ truncated: true }` stub — which the tree used to render as an empty registry. A page that still exceeds the cap is retried with a halved limit; a single record over the cap throws instead of resolving to an empty list, and a daemon that predates limit/cursor falls back to the unpaged call. A failed load now shows a "Couldn't load apps" row with a retry command rather than the "Browse the App Store" empty row.
- Updated dependencies [0ca42d7]
- Updated dependencies [f4b7be3]
- Updated dependencies [4c7253f]
- Updated dependencies [5015995]
- Updated dependencies [5015995]
- Updated dependencies [bd7b215]
- Updated dependencies [2530309]
- Updated dependencies [bf809ab]
- Updated dependencies [1a3836b]
- Updated dependencies [fd346e8]
- Updated dependencies [dbc1964]
- Updated dependencies [bd7b215]
- Updated dependencies [ee63a96]
- Updated dependencies [0e15a50]
- Updated dependencies [4223bf1]
- Updated dependencies [28b4c6b]
- Updated dependencies [d1da214]
- Updated dependencies [8075ad4]
- Updated dependencies [d7ea5cc]
- Updated dependencies [6e0a7aa]
- Updated dependencies [e446a6a]
- Updated dependencies [4b56ce9]
- Updated dependencies [73f1b23]
- Updated dependencies [765660d]
- Updated dependencies [5b792bc]
- Updated dependencies [1d0cbd5]
- Updated dependencies [c70c12b]
- Updated dependencies [d1b33fa]
- Updated dependencies [069a055]
- Updated dependencies [221360d]
- Updated dependencies [0727856]
- Updated dependencies [7c0f9fd]
- Updated dependencies [e01f33d]
- Updated dependencies [fb34c1f]
- Updated dependencies [89258dd]
  - @agentproto/runtime@6.5.0
  - @agentproto/apps@0.28.0
  - @agentproto/mcp-app-host@0.1.6

## 0.26.4

### Patch Changes

- Updated dependencies [8f5a1e7]
- Updated dependencies [c0260c6]
- Updated dependencies [0483150]
- Updated dependencies [36be481]
- Updated dependencies [c38b62d]
- Updated dependencies [02114df]
- Updated dependencies [16b1d92]
- Updated dependencies [686e88a]
- Updated dependencies [686e88a]
- Updated dependencies [448f435]
- Updated dependencies [318b1e2]
- Updated dependencies [4561871]
- Updated dependencies [69c8996]
- Updated dependencies [48d49e2]
- Updated dependencies [080d865]
  - @agentproto/runtime@6.4.0
  - @agentproto/apps@0.27.2

## 0.26.3

### Patch Changes

- Updated dependencies [d6c35a2]
- Updated dependencies [1e91241]
- Updated dependencies [42c6bdb]
- Updated dependencies [2b55d79]
- Updated dependencies [a0ecdcb]
- Updated dependencies [503be3a]
- Updated dependencies [2aaff42]
- Updated dependencies [b497a97]
- Updated dependencies [f7d510e]
- Updated dependencies [c24ca68]
- Updated dependencies [dfafb65]
- Updated dependencies [e16955b]
- Updated dependencies [50d52b7]
- Updated dependencies [d1b04e3]
- Updated dependencies [f6036ca]
- Updated dependencies [ef566ab]
- Updated dependencies [f69f42b]
- Updated dependencies [900e930]
- Updated dependencies [d0d1ca7]
- Updated dependencies [f41f361]
- Updated dependencies [ee5c58b]
- Updated dependencies [45cc872]
- Updated dependencies [29d0326]
- Updated dependencies [d0a6811]
- Updated dependencies [5600477]
- Updated dependencies [aac3b53]
- Updated dependencies [6b341cb]
- Updated dependencies [1b02d76]
- Updated dependencies [cff6724]
- Updated dependencies [609f0d6]
- Updated dependencies [7c4f37a]
- Updated dependencies [42ffebb]
- Updated dependencies [7bb29cb]
- Updated dependencies [d0704e5]
- Updated dependencies [a5400c4]
- Updated dependencies [a26a205]
- Updated dependencies [6d3eec7]
- Updated dependencies [bf69bc9]
- Updated dependencies [8b659ad]
- Updated dependencies [8db9149]
- Updated dependencies [37f5b4c]
- Updated dependencies [c7b9dee]
- Updated dependencies [9b4ba07]
- Updated dependencies [f3598a8]
- Updated dependencies [da8a8d3]
- Updated dependencies [936d50e]
- Updated dependencies [6998655]
- Updated dependencies [4616de7]
- Updated dependencies [3befa19]
- Updated dependencies [65633db]
- Updated dependencies [62e401d]
- Updated dependencies [b1c085f]
- Updated dependencies [3fb2162]
- Updated dependencies [bb3cc99]
- Updated dependencies [c6d6c8f]
- Updated dependencies [bff5cc3]
- Updated dependencies [fe6e962]
- Updated dependencies [456e077]
- Updated dependencies [f4ac7ef]
- Updated dependencies [1524e2a]
- Updated dependencies [35da910]
- Updated dependencies [402b87d]
- Updated dependencies [e5d2279]
- Updated dependencies [cd5f65c]
- Updated dependencies [e52dc4c]
- Updated dependencies [4945451]
- Updated dependencies [718dff0]
- Updated dependencies [d87b343]
- Updated dependencies [9a6479b]
- Updated dependencies [7e86016]
- Updated dependencies [2444253]
- Updated dependencies [5ab5648]
- Updated dependencies [7811321]
- Updated dependencies [8e5c9a8]
- Updated dependencies [af8e0db]
- Updated dependencies [5522a13]
- Updated dependencies [8cca623]
- Updated dependencies [b50ce24]
- Updated dependencies [50f5171]
- Updated dependencies [b211901]
- Updated dependencies [f84d868]
- Updated dependencies [78bc035]
- Updated dependencies [f001d73]
- Updated dependencies [57396eb]
- Updated dependencies [99d13a8]
- Updated dependencies [1142a79]
- Updated dependencies [5cd46c3]
- Updated dependencies [5c17dab]
- Updated dependencies [1c7166a]
- Updated dependencies [4b44596]
- Updated dependencies [3f92da0]
- Updated dependencies [6f92ae1]
- Updated dependencies [b798308]
- Updated dependencies [644f94b]
- Updated dependencies [b18b2ff]
- Updated dependencies [ee72e72]
- Updated dependencies [2feafab]
- Updated dependencies [47ca47d]
- Updated dependencies [b0847c5]
- Updated dependencies [c399f6f]
- Updated dependencies [8c4945b]
- Updated dependencies [b4230d0]
- Updated dependencies [ad36d65]
- Updated dependencies [1fbc828]
  - @agentproto/runtime@6.3.0
  - @agentproto/mcp-app-host@0.1.5
  - @agentproto/apps@0.27.1

## 0.26.2

### Patch Changes

- Updated dependencies [1c3c800]
- Updated dependencies [59d30ee]
- Updated dependencies [eec6ecf]
- Updated dependencies [88087a1]
- Updated dependencies [d7b0174]
- Updated dependencies [d30132f]
- Updated dependencies [fc1e587]
- Updated dependencies [fc1aaae]
- Updated dependencies [0fcf3f4]
- Updated dependencies [06e0ecc]
- Updated dependencies [ec66378]
- Updated dependencies [c7cbcb5]
- Updated dependencies [98ec20f]
- Updated dependencies [4217da7]
- Updated dependencies [2cbfa02]
- Updated dependencies [f17cea4]
- Updated dependencies [bfff8fa]
- Updated dependencies [2fe27c6]
- Updated dependencies [c62b5de]
- Updated dependencies [898175f]
- Updated dependencies [30f500a]
- Updated dependencies [aa778c3]
- Updated dependencies [b08d66d]
- Updated dependencies [ec5f33e]
- Updated dependencies [b33ff7d]
- Updated dependencies [42ea874]
- Updated dependencies [ab9ca12]
- Updated dependencies [fa4dd61]
  - @agentproto/runtime@6.2.0
  - @agentproto/apps@0.27.0

## 0.26.1

### Patch Changes

- Updated dependencies [b4daa21]
- Updated dependencies [bb8ae6b]
- Updated dependencies [ef716d5]
- Updated dependencies [c7a8fb0]
- Updated dependencies [a492f59]
- Updated dependencies [e56ebfe]
- Updated dependencies [8d3a80e]
- Updated dependencies [29a0599]
- Updated dependencies [f12741f]
- Updated dependencies [440acad]
- Updated dependencies [7b7e06b]
- Updated dependencies [35a339d]
- Updated dependencies [8acac8f]
- Updated dependencies [9d55db7]
- Updated dependencies [42d1366]
- Updated dependencies [0664ea3]
- Updated dependencies [ec30aa8]
- Updated dependencies [84345e9]
- Updated dependencies [c0dc0c8]
- Updated dependencies [68a84bc]
- Updated dependencies [1395906]
- Updated dependencies [457da84]
- Updated dependencies [eb4ba8a]
- Updated dependencies [ef84907]
- Updated dependencies [e65057d]
- Updated dependencies [420384b]
- Updated dependencies [6effe4d]
- Updated dependencies [6c86b8c]
- Updated dependencies [650fa3a]
- Updated dependencies [3977111]
- Updated dependencies [24967db]
- Updated dependencies [74c2942]
- Updated dependencies [2cf5019]
- Updated dependencies [ef84907]
- Updated dependencies [61f0498]
- Updated dependencies [ac1a69f]
- Updated dependencies [0bc7927]
- Updated dependencies [b7d4143]
- Updated dependencies [9a31444]
- Updated dependencies [56380b7]
- Updated dependencies [18dd915]
- Updated dependencies [6f84e12]
- Updated dependencies [24967db]
- Updated dependencies [b0d7203]
- Updated dependencies [0380c2b]
  - @agentproto/runtime@6.1.0
  - @agentproto/apps@0.26.0

## 0.26.0

### Minor Changes

- 3b6ef27: Keep model, billing profile, and context policy when restarting a session.

  `@agentproto/cli`: `sessions restart` gains `--model` and `--access-profile` and routes agent restarts through the daemon so spawn fields (model, wallet, policy, lineage) survive.

  `@agentproto/runtime`: the restart override accepts and validates a `contextContinuity` policy, merging it with the previous resolved policy and carrying it onto the restarted descriptor.

  `agentproto-vscode`: expose `SessionDescriptor.modelPolicy` and add `modelsForAccessProfile`, so an access-profile switch can pick a compatible model and restart with model and account applied atomically.

### Patch Changes

- eef3d03: Show AIP-45 mode changes and typed agent prompts in the desktop and VS Code conversation views. A `mode-changed` event renders as a quiet "Mode: plan -> execute" row (with "by agent" and the reason when present). A `question` prompt shows its choices as buttons and takes a free-text answer, and a `plan-approval` prompt shows the plan with Approve and Reject (optional reason). Answers go through the existing permission response path, with the text carried as `feedback`. Prompts and events from older servers render as before.
- 467af3b: Reviewer-proposed changeset for PR #2323. The PR's own changeset covers the worktree/cli/runtime/apps changes; this file additionally bumps `agentproto-vscode` for the mirrored `skipped-stale` outcome and `reason` field in its worktree GC client types. All five packages are listed here in one frontmatter block so no changed package is missed.
- 489ae40: Add an optional `SessionAwaitingQuestion.kind` (`permission`, `context`, or `harness`) so every daemon writer of the awaiting question classifies what kind of wait it is; the operator `session_flag_status` override leaves it absent as unclassified.

  The desktop and VS Code client types mirror the new optional field; those packages are private, so the patch bump only tracks the type-level mirror.

- Updated dependencies [68c476e]
- Updated dependencies [d6c4305]
- Updated dependencies [b67f58e]
- Updated dependencies [0e0fd10]
- Updated dependencies [489ae40]
- Updated dependencies [056a504]
- Updated dependencies [30a58b6]
- Updated dependencies [ac14e7d]
- Updated dependencies [68b4f1e]
- Updated dependencies [c350f3a]
- Updated dependencies [201b612]
- Updated dependencies [ad378ee]
- Updated dependencies [9aa70f2]
- Updated dependencies [42be982]
- Updated dependencies [bbff7ce]
- Updated dependencies [d9a8be3]
- Updated dependencies [709bc8d]
- Updated dependencies [60ef4c7]
- Updated dependencies [14a77d0]
- Updated dependencies [fa8a6bf]
- Updated dependencies [19073d8]
- Updated dependencies [3d4da0b]
- Updated dependencies [3f90a9d]
- Updated dependencies [9e6f54c]
- Updated dependencies [d909a0c]
- Updated dependencies [e45c909]
- Updated dependencies [bcceb41]
- Updated dependencies [b71159f]
- Updated dependencies [03d7c58]
- Updated dependencies [a903334]
- Updated dependencies [37bc541]
- Updated dependencies [40a2617]
- Updated dependencies [4ac415f]
- Updated dependencies [8a28a15]
- Updated dependencies [e395b66]
- Updated dependencies [b3225f0]
- Updated dependencies [e301b84]
- Updated dependencies [5c26879]
- Updated dependencies [66c9f6d]
- Updated dependencies [05437a1]
- Updated dependencies [152ec6e]
- Updated dependencies [11b18bf]
- Updated dependencies [4ed9796]
- Updated dependencies [6b2c2d4]
- Updated dependencies [bd5ba7c]
- Updated dependencies [0d70a0a]
- Updated dependencies [b6d928d]
- Updated dependencies [096cf18]
- Updated dependencies [8c86ff8]
- Updated dependencies [e673406]
- Updated dependencies [dd134f4]
- Updated dependencies [496843d]
- Updated dependencies [4e47016]
- Updated dependencies [4ef88d9]
- Updated dependencies [4de939f]
- Updated dependencies [3b6ef27]
- Updated dependencies [c73874f]
- Updated dependencies [201b612]
- Updated dependencies [e301b84]
- Updated dependencies [f767993]
- Updated dependencies [4de939f]
- Updated dependencies [ad378ee]
- Updated dependencies [99985f0]
- Updated dependencies [467af3b]
- Updated dependencies [4e47016]
- Updated dependencies [79f59ac]
- Updated dependencies [9aa70f2]
- Updated dependencies [26fce99]
- Updated dependencies [152ec6e]
- Updated dependencies [b71159f]
- Updated dependencies [c350f3a]
- Updated dependencies [14a77d0]
- Updated dependencies [b6d928d]
- Updated dependencies [1fdf387]
- Updated dependencies [30961a9]
- Updated dependencies [a764942]
- Updated dependencies [056a504]
- Updated dependencies [89484cb]
- Updated dependencies [e673406]
- Updated dependencies [0d70a0a]
- Updated dependencies [bd5ba7c]
- Updated dependencies [e9ba96a]
- Updated dependencies [4ed9796]
- Updated dependencies [c73874f]
- Updated dependencies [a903334]
- Updated dependencies [2275be0]
- Updated dependencies [483257f]
- Updated dependencies [489ae40]
- Updated dependencies [d6c4305]
- Updated dependencies [9e6f54c]
- Updated dependencies [dd134f4]
- Updated dependencies [3b6ef27]
- Updated dependencies [c576bcd]
- Updated dependencies [8a28a15]
- Updated dependencies [156b6ab]
- Updated dependencies [66c9f6d]
- Updated dependencies [5c26879]
- Updated dependencies [4ef88d9]
- Updated dependencies [d909a0c]
- Updated dependencies [839b223]
- Updated dependencies [1a3b9f9]
- Updated dependencies [b963e07]
- Updated dependencies [096cf18]
- Updated dependencies [05437a1]
- Updated dependencies [42be982]
- Updated dependencies [03d7c58]
- Updated dependencies [c6bf4d1]
- Updated dependencies [6be6ce3]
- Updated dependencies [30fbeb3]
- Updated dependencies [4a1139a]
- Updated dependencies [8c87741]
- Updated dependencies [bcceb41]
- Updated dependencies [f913028]
- Updated dependencies [3b505bf]
- Updated dependencies [4ac415f]
- Updated dependencies [19073d8]
- Updated dependencies [bbff7ce]
- Updated dependencies [40a2617]
- Updated dependencies [6b2c2d4]
- Updated dependencies [fa8a6bf]
- Updated dependencies [ac14e7d]
- Updated dependencies [30a58b6]
- Updated dependencies [4a1139a]
- Updated dependencies [30961a9]
- Updated dependencies [c6bf4d1]
- Updated dependencies [839b223]
- Updated dependencies [f767993]
- Updated dependencies [89484cb]
- Updated dependencies [b963e07]
- Updated dependencies [1fdf387]
- Updated dependencies [d3f8ed3]
- Updated dependencies [e9ba96a]
- Updated dependencies [68b863b]
- Updated dependencies [a5475aa]
- Updated dependencies [3b505bf]
- Updated dependencies [37191ac]
- Updated dependencies [8c87741]
- Updated dependencies [2275be0]
- Updated dependencies [ff61d82]
- Updated dependencies [26fce99]
- Updated dependencies [fe908f2]
- Updated dependencies [f913028]
- Updated dependencies [30fbeb3]
- Updated dependencies [a764942]
- Updated dependencies [2584203]
- Updated dependencies [b2d7afa]
- Updated dependencies [a255a13]
- Updated dependencies [467af3b]
  - @agentproto/runtime@6.0.0
  - @agentproto/apps@0.25.0

## 0.25.1

### Patch Changes

- 97a0074: Rename three packages to their AIP-70 names: `@agentproto/llm-endpoint` to `@agentproto/inference-endpoint` (AIP-61), `@agentproto/app-kit` to `@agentproto/app` (AIP-53) and `@agentproto/mastra` to `@agentproto/bridge` (AIP-52). The old names stay as deprecated re-export shims with the same exports, and every workspace dependency, import, test and doc points at the new names.
- 97a0074: Complete the AIP-52/AIP-53/AIP-61 batch renames: add the canonical `@agentproto/bridge`, `@agentproto/app` and `@agentproto/inference-endpoint` packages (moved from `mastra`, `app-kit` and `llm-endpoint`), keep the old names as deprecated re-export shims, and repoint every workspace dependency, import, test and doc at the new names.

  This complements the changeset already in the PR (`.changeset/aip70-p3-batch7b-renames.md`); the two are merged by changesets so each package is bumped at most once.

- Updated dependencies [aca2e3a]
- Updated dependencies [0c114ae]
- Updated dependencies [56b7fd0]
- Updated dependencies [b60089c]
- Updated dependencies [86e541d]
- Updated dependencies [639d67f]
- Updated dependencies [2e3fa73]
- Updated dependencies [dae78b8]
- Updated dependencies [9ae92a7]
- Updated dependencies [5ce470d]
- Updated dependencies [ff060de]
- Updated dependencies [fb5159a]
- Updated dependencies [1b09503]
- Updated dependencies [a031ce9]
- Updated dependencies [7a90c4b]
- Updated dependencies [97a0074]
- Updated dependencies [bcb6a8c]
- Updated dependencies [ecd171b]
- Updated dependencies [5391176]
- Updated dependencies [6366c83]
- Updated dependencies [f370600]
- Updated dependencies [2aea136]
- Updated dependencies [a54ae71]
- Updated dependencies [89e3acc]
- Updated dependencies [07daf79]
- Updated dependencies [bf31a70]
- Updated dependencies [15c186b]
- Updated dependencies [a68476e]
- Updated dependencies [5a429e0]
- Updated dependencies [c9edab3]
- Updated dependencies [1ac9090]
- Updated dependencies [0f880f5]
- Updated dependencies [e9256c2]
- Updated dependencies [2391104]
- Updated dependencies [1d7b55a]
- Updated dependencies [8d53429]
- Updated dependencies [3e78d31]
- Updated dependencies [449ab6f]
- Updated dependencies [d3dd524]
- Updated dependencies [76003b9]
- Updated dependencies [8c4169e]
- Updated dependencies [5ab8114]
- Updated dependencies [5a429e0]
- Updated dependencies [8c4169e]
- Updated dependencies [8d53429]
- Updated dependencies [c2a17e4]
- Updated dependencies [3d5d2eb]
- Updated dependencies [d3d7119]
- Updated dependencies [804db17]
- Updated dependencies [2391104]
- Updated dependencies [f370600]
- Updated dependencies [0f880f5]
- Updated dependencies [c1a17d7]
- Updated dependencies [df98be7]
- Updated dependencies [9d4f337]
- Updated dependencies [97a0074]
- Updated dependencies [ff060de]
- Updated dependencies [a031ce9]
- Updated dependencies [1b09503]
- Updated dependencies [dae78b8]
- Updated dependencies [5ab8114]
- Updated dependencies [3e78d31]
- Updated dependencies [89e3acc]
- Updated dependencies [ecd171b]
- Updated dependencies [d57dccf]
- Updated dependencies [07daf79]
- Updated dependencies [2aea136]
- Updated dependencies [9ae92a7]
- Updated dependencies [02c8d08]
- Updated dependencies [2e3fa73]
- Updated dependencies [7114c28]
- Updated dependencies [5ce470d]
- Updated dependencies [fb5159a]
- Updated dependencies [3c0045a]
- Updated dependencies [aca2e3a]
- Updated dependencies [8955834]
- Updated dependencies [b626b79]
- Updated dependencies [3c0045a]
- Updated dependencies [dfb1aef]
- Updated dependencies [d3ce829]
- Updated dependencies [8955834]
- Updated dependencies [2797c4a]
- Updated dependencies [0aa32f3]
- Updated dependencies [68485ca]
- Updated dependencies [9d4f337]
- Updated dependencies [3d5d2eb]
- Updated dependencies [02c8d08]
- Updated dependencies [d3d7119]
- Updated dependencies [7114c28]
- Updated dependencies [b626b79]
- Updated dependencies [34216fc]
- Updated dependencies [df98be7]
- Updated dependencies [d57dccf]
  - @agentproto/runtime@5.30.0
  - @agentproto/apps@0.24.2
  - @agentproto/mcp-app-host@0.1.4

## 0.25.0

### Minor Changes

- a3075d4: Auth-profile switching: pick an existing profile for a session, and move every session off a profile in one command.

  The VS Code extension's session "Auth profile" picker only offered "+ add profile": the existing profiles in `~/.agentproto/auth-profiles.json` were never listed, because the picker showed only the profiles the CATALOG marked eligible for the session's route, and that set is empty whenever the route lookup misses. The picker now lists the profiles the daemon knows (name/label only, never key material) and, when one is picked, restarts the session onto it via `POST /sessions/:id/restart` with `access.profileRef`.

  The new `agentproto sessions switch-profile --from <profileRef> --to <profileRef>` does the same for a whole fleet: every session currently billing against the `from` profile is restarted onto the `to` profile in one command. Live sessions are restarted too (any in-flight turn is interrupted); use `--dry-run` to preview.

  - The restart keeps the session's POSTURE: switching the wallet never silently changes what the agent may do.
  - A restart continues the conversation under a NEW session id, so the cron jobs that targeted the old id are RE-ARMED: their target moves to the successor id (persisted with the job file), instead of failing the next tick with "session not found". Agent-label targets are resolved at fire time and need no re-arm.

- a544d88: Continue-fresh no longer renames the session: the new session keeps EXACTLY the previous label and title (like a session that compacts in place), and the continuation lineage is shown separately via a new `continuationGeneration` descriptor field (previous generation + 1, starting at 1; exposed in the session list/show/tree/evidence projections). Sessions still carrying a legacy ` (continued)` / ` (continued N)` suffix get their clean name back on their next continuation (`stripContinuedSuffix`). VS Code session rows show a `↻ N` badge with a "Continued N times — previous: <prev>" tooltip and an action to open the previous session in the chain.
- 62f0ec1: Surfaces a session's daemon-reported `awaitingQuestion` as answerable UI. The runtime adds an optional `SessionAwaitingQuestion.recommended` field (set by the context-continuity ask to `continue-fresh`) so clients can mark the daemon's own recommendation, and the VS Code extension gains a new `agentproto.answerSessionQuestion` command that quick-picks the enumerated options and sends the chosen one verbatim through the normal prompt path. Tree rows, tooltips, webview rows, and the transcript pause card lead with the question text and its options, while an `awaitingInput` session without a question now reads as the calm `idle-awaiting` / "idle, waiting for next prompt" parked state.
- a3075d4: Auth-profile switching across the fleet and in the VS Code extension.

  `agentproto sessions switch-profile --from <profileRef> --to <profileRef>` moves every session billing against one profile onto another through the daemon's restart-with-override route, with `--dry-run` and `--json` output.

  The runtime re-arms `prompt-session` cron jobs on a session restart: when the conversation continues under a new session id, jobs that named the retired id are re-pointed at the successor (persisted with the job file) instead of failing their next tick. Agent-label targets are resolved at fire time and are left alone.

  `agentproto-vscode`'s session auth-profile picker now lists every profile the daemon knows (eligible ones first, the rest flagged), and applies the pick via `restartSessionWithOverride`, so a session whose route the catalog does not know no longer offers only "+ add profile".

- 39d69ba: Live model switch now uses the running agent's own vocabulary instead of the catalog id.

  `SessionDescriptor.configOptions` (runtime) is a read-time projection of the live harness's advertised ACP `configOptions` (stamped at `list()`/`get()`, never persisted), and `POST /sessions/:id/model` sends an advertised value verbatim rather than catalog wire-normalizing it. The VS Code model picker (`changeModel` / `sessionConfig`) re-reads the live session, offers the agent's accepted values as extra rows, and flags catalog ids the agent would reject as restart-only.

- 62f0ec1: A session parked on the daemon's `awaitingQuestion` is now answerable in one click from the VS Code session list and the transcript panel. The tree row and webview list lead with the question text ("Context is at 69%. Continue fresh to avoid losing continuity?" with its `continue-fresh` / `handoff:*` / `keep-going` options), the tooltip carries the full option list with the daemon-recommended one check-marked (NEW `SessionAwaitingQuestion.recommended`, set by the runtime's context-continuity ask to `continue-fresh`), and a new `agentproto.answerSessionQuestion` command quick-picks those options and sends the chosen one verbatim through the normal prompt path. A session flagged `awaitingInput` WITHOUT a question no longer alarms: it reads "idle, waiting for next prompt" with the calm quiet dot (tree icon `iconForSession`, webview list `idle-awaiting` row status, transcript tab `titleStatusState` refinement). The transcript pause card renders the question text, heuristic-source hint, and the same option buttons — each sending the exact option string via the normal composer send path.

### Patch Changes

- a33bdeb: **Output change (backwards-compatible shape, different default fields):** `adapter_list`'s COMPACT default projection no longer includes the `models` id array — it now emits `installed` (package presence: only status `supported` reports false; `available` and `unresolvable` still count as installed) and `modelCount` instead, because the model arrays pushed the whole listing past the daemon's 100 KB MCP result cap and produced a `{ truncated: true }` stub callers misread as an empty list. Consumers needing model ids must pass `full: true` (page it with `limit`/`cursor`). `AdapterListEntry` gains the optional `status` the merged listing already carries.

  `@agentproto/app-client`'s runner picker walks `limit`/`cursor` pages of the compact rows (no `fields` filter — that bypasses the compact projection and would re-ship the unbounded model arrays), filters not-installed catalog rows out of the dropdown, and surfaces a truncated stub as an error instead of an empty list.

  `agentproto-vscode`'s `DaemonClient.listAdapters()` page-walks full detail with `limit`/`cursor` (typed `McpInvalidParamsError` fallback for daemons predating the pagination params, `McpResultTruncatedError` instead of an empty list); `sessionConfig`, the harnesses tree, the Harnesses webview, the auth/model mind map, the auth explorer and the Configuration Lab surface a failed listing as an error instead of "no adapters installed".

- f8a0013: The runtime adds a pageable `adapter_models` MCP tool and an `adapter` filter on `adapter_list`, and its compact `adapter_list` projection now surfaces each adapter's exact `status`, picker `hint`, and `modes` (id/status/status_note) so list-only clients can render readiness without a `full` round-trip; `AdapterListEntry` is typed with the optional `modelDetails` rows.

  `agentproto-vscode` consumes those compact rows in the Harnesses tree, pages per-adapter model detail, and narrows the legacy-daemon fallback to genuine unknown-tool/method errors so a tool-level "adapter … was not found" is no longer misread as a missing tool.

- f8a0013: Keep the VS Code harness surfaces under the daemon's MCP result cap after the `adapter_list` compact change. `agentproto-vscode`'s `DaemonClient.listAdapters()` now pages the COMPACT rows (no `full`) and exposes `getAdapter(slug)` / `listAdapterModels(slug)` for one adapter's detail; the harnesses tree, auth/model map, auth explorer, Configuration Lab, spawn wizard, change-model and session-config pickers load detail per adapter only when they need it. The runtime adds an `adapter` filter to `adapter_list` and a NEW pageable `adapter_models` tool so even a runaway model list (opencode is ~700 ids) can be fetched one page at a time. The runtime's compact `adapter_list` projection now also surfaces each adapter's exact `status`, picker `hint`, and `modes` (id/status) — enough for list-only UI clients to render without a `full` round-trip — and `AdapterListEntry` is typed with the optional `modelDetails` rows `adapter_models` serves.
- b58e083: Restore wallet (auth-profile) choice in the VS Code launch and change-wallet pickers after the catalog went compact. The runtime's `catalog_models` COMPACT rows now carry the cheap presence ids — `eligibleProfiles`, `adapters`, `adapterModes` — so a client paging COMPACT rows can resolve "which wallet can bill this route" without a `full: true` round trip that overruns the MCP result cap and truncates to a stub the client misreads as an empty catalog. `agentproto-vscode`'s `DaemonClient.catalogModels()` now pages that tool with `limit`/`cursor` (falling back to one unpaged full call on pre-pagination daemons) instead of asking for the whole full catalog in a single result — the truncated full response used to leave the spawn wizard on the manifest fallback (no route, so only the daemon's default wallet ever attached) and the change-wallet access chip offering only "Add a new wallet". It also accepts an optional adapter slug, and every adapter-scoped picker (spawn wizard, change-model, session config/access, transcript route chip, Configuration Lab) now asks with it: the unscoped route unions every curating adapter's auth surface, so its eligibleProfiles could name wallets that adapter's spawn then refuses with `access_profile_ineligible` (the reported `moonshot-api` / `claude-sdk` 400). Also fixed: the wizard no longer fetches the whole catalog up front, only the picked harness's slice.
- Updated dependencies [d732326]
- Updated dependencies [a3075d4]
- Updated dependencies [07f5b70]
- Updated dependencies [d03ca33]
- Updated dependencies [e4ca9cc]
- Updated dependencies [a884e9d]
- Updated dependencies [379eb05]
- Updated dependencies [486339e]
- Updated dependencies [8954bba]
- Updated dependencies [c66d8bf]
- Updated dependencies [43e1fbc]
- Updated dependencies [a544d88]
- Updated dependencies [c9553f7]
- Updated dependencies [46faeb4]
- Updated dependencies [a33bdeb]
- Updated dependencies [1b79127]
- Updated dependencies [7066458]
- Updated dependencies [fb8341d]
- Updated dependencies [39d69ba]
- Updated dependencies [d1e8263]
- Updated dependencies [1620b03]
- Updated dependencies [74e8a71]
- Updated dependencies [92e4e99]
- Updated dependencies [42f8b1c]
- Updated dependencies [e4d1185]
- Updated dependencies [1b79127]
- Updated dependencies [43e1fbc]
- Updated dependencies [7686e56]
- Updated dependencies [f8a0013]
- Updated dependencies [62f0ec1]
- Updated dependencies [471c1da]
- Updated dependencies [486339e]
- Updated dependencies [fb8341d]
- Updated dependencies [8954bba]
- Updated dependencies [1620b03]
- Updated dependencies [d03ca33]
- Updated dependencies [92e4e99]
- Updated dependencies [a3075d4]
- Updated dependencies [39d69ba]
- Updated dependencies [379eb05]
- Updated dependencies [e489439]
- Updated dependencies [d1e8263]
- Updated dependencies [7066458]
- Updated dependencies [36ac93e]
- Updated dependencies [4191fe7]
- Updated dependencies [9705c46]
- Updated dependencies [471c1da]
- Updated dependencies [36ac93e]
- Updated dependencies [e4d1185]
- Updated dependencies [fb025f0]
- Updated dependencies [a63eafb]
- Updated dependencies [7686e56]
- Updated dependencies [6a2542f]
- Updated dependencies [4191fe7]
- Updated dependencies [9309cd5]
- Updated dependencies [f8a0013]
- Updated dependencies [62f0ec1]
- Updated dependencies [b58e083]
  - @agentproto/runtime@5.29.0
  - @agentproto/apps@0.24.1
  - @agentproto/mcp-app-host@0.1.4

## 0.24.3

### Patch Changes

- Updated dependencies [7bf4955]
- Updated dependencies [ed1462e]
- Updated dependencies [cc06be2]
- Updated dependencies [b2593c3]
- Updated dependencies [e2d0b48]
- Updated dependencies [7bf4955]
- Updated dependencies [8b228b0]
- Updated dependencies [cc06be2]
- Updated dependencies [ed1462e]
- Updated dependencies [4d50b9b]
- Updated dependencies [e2d0b48]
- Updated dependencies [8b228b0]
- Updated dependencies [4d50b9b]
- Updated dependencies [f641bc8]
  - @agentproto/runtime@5.28.0
  - @agentproto/apps@0.24.0

## 0.24.2

### Patch Changes

- Updated dependencies [7411ddf]
  - @agentproto/runtime@5.27.1

## 0.24.1

### Patch Changes

- Updated dependencies [6d8a531]
- Updated dependencies [8ea3ce4]
- Updated dependencies [9a90833]
- Updated dependencies [4c5f6e4]
- Updated dependencies [57ae214]
- Updated dependencies [13390f0]
- Updated dependencies [22ab84f]
- Updated dependencies [9a90833]
- Updated dependencies [22ab84f]
- Updated dependencies [ca9dc5e]
- Updated dependencies [4c5f6e4]
- Updated dependencies [13390f0]
  - @agentproto/runtime@5.27.0
  - @agentproto/apps@0.23.7

## 0.24.0

### Minor Changes

- f2205fd: Add a recent-activity guard to `worktree gc`: a worktree whose own git index mtime is younger than `--active-minutes` (default 60, `0` disables) classifies `hold` with reason `recent-activity`, at plan time and again in apply's pre-removal re-check, so an actively-edited worktree is never reclaimed or salvaged. Plumbed end-to-end through the worktree engine (`PlanGcInput`/`ApplyGcOptions`), the runtime `worktree_gc` MCP tool and `POST /worktrees/gc` body, the `agentproto worktree gc --active-minutes` CLI flag, and the VS Code daemon client (`DaemonClient.gcWorktrees`). Apply outcomes and daemon plan/outcome views now carry the hold reason.
- f2205fd: `worktree gc` now refuses to touch a recently-active worktree. A worktree whose own git index was written within the last 60 minutes (the worktree's private index — checkout/add/commit/status all rewrite it, so a young mtime means someone is working in there regardless of what any session registry knows) classifies `hold` with hold reason `recent-activity`, never `reclaim`/`salvage`, at plan time and again in apply's pre-removal re-check; the index mtime is always read before gc's own `git status` so the sweep can't report itself as activity. Plumbed end-to-end as `activeMinutes` (engine `PlanGcInput`/`ApplyGcOptions`, the `worktree_gc` MCP tool and `POST /worktrees/gc` body, `agentproto worktree gc --active-minutes <n>`, and the VS Code daemon client) with default 60; `0` disables the guard. Apply outcomes and the daemon's plan/outcome views now carry the hold reason, and a plan entry that became recently active between plan and apply aborts as `aborted-reclassified` to hold instead of acting on the stale plan.

### Patch Changes

- 8adcb70: Fix cross-route model switches in the VS Code extension. `model` and `access` are independent restart axes, but the daemon validates the pair, so moving a session to a model on another route (e.g. `opencode/x` → `opencode-go/x`) with the old auth profile carried forward failed with a 400. The restart flows now resolve the target route's eligible profiles and, when the attached wallet is not among them, attach the first eligible profile in the same `session_restart` override (or surface a clear error when the target route has no eligible profile). The daemon's eligibility rule is unchanged.
- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- Updated dependencies [e9e2cb5]
- Updated dependencies [46244e2]
- Updated dependencies [743fa74]
- Updated dependencies [78a3983]
- Updated dependencies [80f0060]
- Updated dependencies [e736c7c]
- Updated dependencies [01ea248]
- Updated dependencies [629e42c]
- Updated dependencies [b324f0e]
- Updated dependencies [3c30cda]
- Updated dependencies [70d533f]
- Updated dependencies [7e5ffd8]
- Updated dependencies [f2205fd]
- Updated dependencies [ef1c877]
- Updated dependencies [11f986f]
- Updated dependencies [c30bf32]
- Updated dependencies [239fe1f]
- Updated dependencies [e9e2cb5]
- Updated dependencies [3c30cda]
- Updated dependencies [9b99d62]
- Updated dependencies [74f982c]
- Updated dependencies [2d61d46]
- Updated dependencies [9b836b4]
- Updated dependencies [743fa74]
- Updated dependencies [f1d0c95]
- Updated dependencies [0b43b1f]
- Updated dependencies [7e5ffd8]
- Updated dependencies [11f986f]
- Updated dependencies [f915069]
- Updated dependencies [629e42c]
- Updated dependencies [3a50c3d]
- Updated dependencies [2d61d46]
- Updated dependencies [f1d0c95]
- Updated dependencies [3c30cda]
- Updated dependencies [0b43b1f]
- Updated dependencies [9b836b4]
- Updated dependencies [239fe1f]
- Updated dependencies [c30bf32]
- Updated dependencies [7d7aaf9]
- Updated dependencies [9b99d62]
- Updated dependencies [ef1c877]
- Updated dependencies [70d533f]
- Updated dependencies [74f982c]
- Updated dependencies [f2205fd]
  - @agentproto/runtime@5.26.0
  - @agentproto/apps@0.23.6
  - @agentproto/mcp-app-host@0.1.4

## 0.23.2

### Patch Changes

- Updated dependencies [42dfcb1]
- Updated dependencies [c0dad4a]
- Updated dependencies [65c31b6]
- Updated dependencies [f0d2860]
- Updated dependencies [345cf99]
- Updated dependencies [f1e23ad]
- Updated dependencies [350e966]
- Updated dependencies [6e75183]
- Updated dependencies [0939143]
- Updated dependencies [345cf99]
- Updated dependencies [65c31b6]
- Updated dependencies [42dfcb1]
- Updated dependencies [350e966]
- Updated dependencies [c0dad4a]
- Updated dependencies [f0a0d89]
- Updated dependencies [f1e23ad]
- Updated dependencies [0939143]
- Updated dependencies [80fbfbe]
  - @agentproto/runtime@5.25.0
  - @agentproto/apps@0.23.5

## 0.23.1

### Patch Changes

- Updated dependencies [a2cd821]
- Updated dependencies [3a02a3b]
- Updated dependencies [8a068e9]
- Updated dependencies [0d1cb7b]
- Updated dependencies [a2cd821]
- Updated dependencies [c4f6652]
- Updated dependencies [8a068e9]
- Updated dependencies [3a02a3b]
- Updated dependencies [c4f6652]
  - @agentproto/runtime@5.24.0
  - @agentproto/apps@0.23.4

## 0.23.0

### Minor Changes

- 583e7bc: Sessions entering needs-you now raise a warning toast even when not watched; other states still notify only for watched sessions.

### Patch Changes

- 7314270: Add a cloud-badged Claude icon for the `claude-code-cloud` adapter.
- 48ead31: Only persist the watched-sessions activity baseline when it actually changes, avoiding a workspaceState write on every poll.
- 58c4eed: Forward posture to the box's agent_start for sandbox spawns and restarts, surface the box's spawnEnforcedPostures, expose spawnEnforcedPostures on adapter listings, and label spawn-enforced postures "(enforced)" in the VS Code posture picker and Configuration Lab.
- Updated dependencies [3c94e79]
- Updated dependencies [ebfd261]
- Updated dependencies [d40020f]
- Updated dependencies [2b6189d]
- Updated dependencies [d6ccf1f]
- Updated dependencies [855a9de]
- Updated dependencies [6796022]
- Updated dependencies [28b35b3]
- Updated dependencies [c6ac536]
- Updated dependencies [28b35b3]
- Updated dependencies [58c4eed]
- Updated dependencies [179ea46]
- Updated dependencies [84d3993]
- Updated dependencies [2b6189d]
- Updated dependencies [98cce09]
- Updated dependencies [0bc2def]
- Updated dependencies [6e9b912]
- Updated dependencies [e584cb3]
- Updated dependencies [84cd47a]
- Updated dependencies [98cce09]
- Updated dependencies [b0224c7]
- Updated dependencies [0bc2def]
- Updated dependencies [58c4eed]
- Updated dependencies [6e9b912]
- Updated dependencies [50dffe6]
- Updated dependencies [b83773b]
- Updated dependencies [96e5008]
- Updated dependencies [50dffe6]
- Updated dependencies [87dfdfd]
  - @agentproto/runtime@5.23.0
  - @agentproto/mcp-app-host@0.1.3
  - @agentproto/apps@0.23.3

## 0.22.12

### Patch Changes

- 884868e: `session_mark_completed` accepts already-terminal sessions via the new `registry.resolveOutcome`, and the new exported `isOutcomeCompleted` makes presence and VS Code session badges treat resolved rows as completed instead of failed.
- Updated dependencies [38a1c34]
- Updated dependencies [c7a240b]
- Updated dependencies [5982c03]
- Updated dependencies [56efb5a]
- Updated dependencies [a727b5f]
- Updated dependencies [1576bbb]
- Updated dependencies [19f5b2b]
- Updated dependencies [884868e]
- Updated dependencies [8b4135e]
- Updated dependencies [884868e]
- Updated dependencies [e296593]
- Updated dependencies [49661e7]
  - @agentproto/runtime@5.22.0
  - @agentproto/apps@0.23.2

## 0.22.11

### Patch Changes

- f776cd2: restartPolicy.on gains "sandbox-gone": a dead box session whose box is gone moves to a fresh box (runtime), new daemon.sandboxGoneRestartDefault wired through `serve` (cli), and the vscode RestartPolicy type accepts the new value.
- 65cd742: Add typed `SessionRestartError` (with helpers and types) to the runtime, and surface the typed restart failure reason through the apps panel bridge, the CLI `describeRestartFailure` output, and the VS Code extension.
- Updated dependencies [50d43af]
- Updated dependencies [55a7a96]
- Updated dependencies [f776cd2]
- Updated dependencies [24f1cf5]
- Updated dependencies [189a0f8]
- Updated dependencies [37562ef]
- Updated dependencies [25e09ae]
- Updated dependencies [0f7808d]
- Updated dependencies [dc01c8b]
- Updated dependencies [e1a291b]
- Updated dependencies [dc01c8b]
- Updated dependencies [2f4e9d1]
- Updated dependencies [f776cd2]
- Updated dependencies [65cd742]
- Updated dependencies [5109708]
- Updated dependencies [de86dfe]
- Updated dependencies [65cd742]
- Updated dependencies [f302725]
- Updated dependencies [2f4e9d1]
- Updated dependencies [c1e3dfd]
- Updated dependencies [7fb3f52]
- Updated dependencies [1318308]
  - @agentproto/runtime@5.21.0
  - @agentproto/apps@0.23.1

## 0.22.10

### Patch Changes

- Updated dependencies [c209fa3]
- Updated dependencies [1bfce97]
- Updated dependencies [22cfadd]
- Updated dependencies [8ad6546]
- Updated dependencies [834ec33]
- Updated dependencies [fe3c879]
- Updated dependencies [acb8329]
- Updated dependencies [ddc14a6]
- Updated dependencies [cedd329]
- Updated dependencies [36dac26]
- Updated dependencies [27700c4]
- Updated dependencies [2dda22e]
- Updated dependencies [3c5c88f]
- Updated dependencies [e8da13a]
- Updated dependencies [e8da13a]
- Updated dependencies [ff572e6]
- Updated dependencies [c6f1288]
- Updated dependencies [f4d5fbb]
- Updated dependencies [060dea8]
- Updated dependencies [795c382]
- Updated dependencies [e74439f]
- Updated dependencies [ffc3208]
- Updated dependencies [19c82a5]
  - @agentproto/runtime@5.20.0
  - @agentproto/apps@0.23.0

## 0.22.9

### Patch Changes

- Updated dependencies [34f035b]
- Updated dependencies [66fc997]
- Updated dependencies [0922fcf]
- Updated dependencies [8f5d7de]
- Updated dependencies [f9375e0]
- Updated dependencies [c0c2fd8]
- Updated dependencies [3ce88cc]
- Updated dependencies [ddb440c]
- Updated dependencies [3bf44a7]
- Updated dependencies [ebfbfe2]
- Updated dependencies [0e5a8bc]
- Updated dependencies [ebfbfe2]
- Updated dependencies [d16c74c]
- Updated dependencies [877bc60]
- Updated dependencies [0e01bd3]
- Updated dependencies [d7e24ba]
- Updated dependencies [245ece0]
- Updated dependencies [54a63fb]
  - @agentproto/runtime@5.19.0

## 0.22.8

### Patch Changes

- Updated dependencies [94f29e6]
- Updated dependencies [dee54cb]
- Updated dependencies [3f31dfb]
- Updated dependencies [6a9bb92]
  - @agentproto/runtime@5.18.0
  - @agentproto/apps@0.22.1

## 0.22.7

### Patch Changes

- Updated dependencies [c642dfd]
- Updated dependencies [63f27e8]
- Updated dependencies [0e8cd2d]
- Updated dependencies [1195dd6]
- Updated dependencies [1255f14]
- Updated dependencies [2af5732]
- Updated dependencies [05e1710]
- Updated dependencies [73f807e]
- Updated dependencies [f3665ea]
- Updated dependencies [9c402bb]
  - @agentproto/runtime@5.17.0
  - @agentproto/apps@0.22.0

## 0.22.6

### Patch Changes

- 2c3ae86: Clarify the "unbillable" model hint and refresh auth profiles webview data when it becomes visible.
- Updated dependencies [120cbbc]
- Updated dependencies [35fffc9]
- Updated dependencies [6dec0d4]
- Updated dependencies [00fed67]
- Updated dependencies [c982376]
- Updated dependencies [927b257]
- Updated dependencies [dcf3f33]
- Updated dependencies [00fed67]
- Updated dependencies [35fffc9]
- Updated dependencies [ecb70c1]
- Updated dependencies [fdb7e74]
- Updated dependencies [86f43d7]
  - @agentproto/runtime@5.16.0
  - @agentproto/apps@0.21.2

## 0.22.5

### Patch Changes

- Updated dependencies [66a2708]
- Updated dependencies [eee0a3c]
- Updated dependencies [60a1fd2]
- Updated dependencies [ab367ec]
- Updated dependencies [60a1fd2]
- Updated dependencies [1049264]
- Updated dependencies [17c17f5]
  - @agentproto/runtime@5.15.0
  - @agentproto/apps@0.21.1

## 0.22.4

### Patch Changes

- Updated dependencies [4a833e9]
- Updated dependencies [1dedaaa]
- Updated dependencies [19a1c97]
- Updated dependencies [a8df730]
- Updated dependencies [5b021a8]
- Updated dependencies [1645a51]
- Updated dependencies [6cf7140]
- Updated dependencies [e190733]
- Updated dependencies [6bcecee]
- Updated dependencies [36425c9]
- Updated dependencies [ca14bc2]
- Updated dependencies [9c8996e]
- Updated dependencies [a116799]
- Updated dependencies [e927cb2]
- Updated dependencies [8987507]
- Updated dependencies [66d076a]
- Updated dependencies [2eeeb57]
- Updated dependencies [ca14bc2]
- Updated dependencies [4c9745d]
- Updated dependencies [754a694]
- Updated dependencies [6a86cd8]
- Updated dependencies [91630ea]
- Updated dependencies [2e7d918]
- Updated dependencies [ef1fb49]
- Updated dependencies [81196cb]
  - @agentproto/runtime@5.14.0
  - @agentproto/apps@0.21.0

## 0.22.3

### Patch Changes

- 5733913: Docs: update CLI app verb list, session-steward workflow rule text, and VS Code README (App Store entry point).
- Updated dependencies [0ea7fe9]
- Updated dependencies [796e0f3]
- Updated dependencies [25ffb55]
- Updated dependencies [ebf8631]
- Updated dependencies [31fbe12]
- Updated dependencies [badf321]
- Updated dependencies [3e46f5a]
- Updated dependencies [9aed05d]
- Updated dependencies [c5a67f7]
- Updated dependencies [5733913]
- Updated dependencies [dad18f3]
- Updated dependencies [70b8e9c]
- Updated dependencies [badf321]
- Updated dependencies [ccebf3b]
- Updated dependencies [7512f38]
- Updated dependencies [67104f5]
- Updated dependencies [70b8e9c]
- Updated dependencies [dad18f3]
- Updated dependencies [a32538f]
- Updated dependencies [87b658a]
- Updated dependencies [17112d0]
  - @agentproto/runtime@5.13.0
  - @agentproto/apps@0.20.3

## 0.22.2

### Patch Changes

- Updated dependencies [c1583a5]
- Updated dependencies [fdaaf7d]
- Updated dependencies [ddbc8ca]
- Updated dependencies [fdaaf7d]
- Updated dependencies [690f31a]
- Updated dependencies [468059d]
- Updated dependencies [11d503f]
- Updated dependencies [baebdce]
- Updated dependencies [1e758e6]
  - @agentproto/runtime@5.12.0
  - @agentproto/apps@0.20.2

## 0.22.1

### Patch Changes

- 1130a2d: App Store empty states and catalog verbs. `agentproto app install @scope/name` installs the daemon catalog entry's pinned source (an existing path still wins). New `agentproto app catalog`, `app uninstall`, `app update` and `app store` verbs, and `app list` points at the store when nothing is installed. The VS Code apps view offers "Browse the App Store" instead of a dead end, the session-chat launcher shows a working install command plus an absolute App Store deep link, and onboarding proposes featured catalog apps (opt-in, skipped offline).
- 1130a2d: App Store empty states and catalog verbs: `app install @scope/name`, `app catalog`, `app uninstall`, `app update`, `app store`; session-chat App Store deep link; VS Code apps view welcome state.
- Updated dependencies [1130a2d]
- Updated dependencies [d147f9f]
- Updated dependencies [1130a2d]
- Updated dependencies [9018b92]
  - @agentproto/apps@0.20.1
  - @agentproto/runtime@5.11.1

## 0.22.0

### Minor Changes

- f3e06dc: Add the App Store builtin panel (`@agentproto/store`, tool `agentproto_store`): the browse/install surface over `app_catalog` / `app_list` / `app_updates`, with confirmed installs (`app_install` issued from an app panel's tool-call surface now answers a `{needsConfirmation}` preview first and installs only on a second call echoing the preview's `confirm` token; direct MCP/CLI calls are unchanged), `app_resync` / `app_uninstall` actions, install-from-URL, catalog sources warnings, builtin panels, and `GET /store` redirecting to `/apps/@agentproto/store/ui` with the query preserved. VS Code: `agentproto.openStore` command.

### Patch Changes

- Updated dependencies [6c6cbd3]
- Updated dependencies [ce27b0d]
- Updated dependencies [a55c647]
- Updated dependencies [3ea7d79]
- Updated dependencies [f3e06dc]
- Updated dependencies [2ed619f]
  - @agentproto/runtime@5.11.0
  - @agentproto/apps@0.20.0

## 0.21.0

### Minor Changes

- 2346c07: Pinned-group ordering in the sessions webview: rows sort by the daemon-persisted `pinnedOrder` (legacy pins last), with hover-revealed ↑/↓ buttons on pinned root rows that call the new `POST /sessions/pinned/order` via `DaemonClient.reorderPinned`. A pinned session receiving a message no longer moves within the Pinned group.

### Patch Changes

- Updated dependencies [702899a]
- Updated dependencies [9455c0e]
- Updated dependencies [530c3ec]
- Updated dependencies [c72bbd4]
- Updated dependencies [9391218]
- Updated dependencies [5983ec5]
- Updated dependencies [7d5a6c6]
- Updated dependencies [d7986c9]
- Updated dependencies [f4ac811]
- Updated dependencies [2049adb]
- Updated dependencies [2346c07]
- Updated dependencies [58d5a41]
- Updated dependencies [2049adb]
- Updated dependencies [5cd6c9b]
- Updated dependencies [cf17fd2]
- Updated dependencies [be03ed4]
- Updated dependencies [5787677]
- Updated dependencies [7ff4ece]
- Updated dependencies [7ff4ece]
- Updated dependencies [ed6c48b]
- Updated dependencies [ef89993]
- Updated dependencies [42de70d]
- Updated dependencies [15d4c6f]
- Updated dependencies [41917fd]
- Updated dependencies [ef4523f]
- Updated dependencies [603aad9]
- Updated dependencies [c8d918f]
- Updated dependencies [7677a5c]
- Updated dependencies [9c7f686]
- Updated dependencies [205bade]
- Updated dependencies [be03ed4]
- Updated dependencies [953ce06]
  - @agentproto/runtime@5.10.0
  - @agentproto/apps@0.19.0

## 0.20.7

### Patch Changes

- Updated dependencies [a75032a]
- Updated dependencies [20dd08f]
- Updated dependencies [3959962]
- Updated dependencies [c2472bf]
- Updated dependencies [1a2ca41]
- Updated dependencies [16a3b8f]
- Updated dependencies [a8d3495]
- Updated dependencies [6ccad21]
- Updated dependencies [22f58a7]
- Updated dependencies [a8d3495]
  - @agentproto/runtime@5.9.0

## 0.20.6

### Patch Changes

- Updated dependencies [0b76d49]
- Updated dependencies [2d4457e]
- Updated dependencies [a878968]
- Updated dependencies [a878968]
- Updated dependencies [d0be488]
  - @agentproto/runtime@5.8.0
  - @agentproto/apps@0.18.0

## 0.20.5

### Patch Changes

- Updated dependencies [399fd2a]
- Updated dependencies [f6b1555]
- Updated dependencies [662ce60]
- Updated dependencies [f6b1555]
  - @agentproto/runtime@5.7.0

## 0.20.4

### Patch Changes

- Updated dependencies [11c1e09]
- Updated dependencies [76876bc]
- Updated dependencies [8e00a1a]
  - @agentproto/runtime@5.6.0
  - @agentproto/apps@0.17.2

## 0.20.3

### Patch Changes

- Updated dependencies [a4f3130]
- Updated dependencies [6bace2a]
  - @agentproto/runtime@5.5.0

## 0.20.2

### Patch Changes

- Updated dependencies [91d29b3]
  - @agentproto/runtime@5.4.1

## 0.20.1

### Patch Changes

- Updated dependencies [5b6f5d7]
- Updated dependencies [c0101dd]
- Updated dependencies [5b6f5d7]
  - @agentproto/runtime@5.4.0
  - @agentproto/apps@0.17.1

## 0.20.0

### Minor Changes

- 9002043: `@agentproto/runtime`: the session list projections (`GET /sessions` summary and the compact `session_list` item) now carry `lastError` (capped at 2000 chars), so list views can show why an errored session died.

  `agentproto-vscode`: the sessions webview derives a short, readable failure cause from `lastError` (`failureCauseFor`), renders it error-styled with the full error as a row tooltip, and splits errored sessions into a dedicated "Failed" section — "Attention" now holds stalled sessions only.

### Patch Changes

- 88f2836: Weekly minor/patch dependency bumps across workspaces (@modelcontextprotocol/sdk 1.30.0 → 1.30.1, @anthropic-ai/claude-agent-sdk 0.3.282 → 0.3.283, turbo 2.10.12 → 2.11.5, @tauri-apps/* 2.12, @tanstack/react-query 5.104, e2b 2.51, @earendil-works/pi-tui 0.87, tsx 4.23.15, @types/vscode 1.138).
- d7c8225: fix(vscode): keep `@ast-grep/napi` external in the extension bundle so esbuild no longer attempts to inline its native `.node` binary; Mastra's AST edit tool is simply unavailable in the VS Code host when the module is absent.
- Updated dependencies [3bab874]
- Updated dependencies [003d217]
- Updated dependencies [e0e7f09]
- Updated dependencies [d9cd5d7]
- Updated dependencies [c86b801]
- Updated dependencies [b31de6f]
- Updated dependencies [0329a22]
- Updated dependencies [2977214]
- Updated dependencies [7130165]
- Updated dependencies [d13db8f]
- Updated dependencies [428f72f]
- Updated dependencies [7130165]
- Updated dependencies [51561f3]
- Updated dependencies [b63c311]
- Updated dependencies [7130165]
- Updated dependencies [f058a9b]
- Updated dependencies [88f2836]
- Updated dependencies [e9400e1]
- Updated dependencies [7a5c2d1]
- Updated dependencies [461df5e]
- Updated dependencies [3cf99c3]
- Updated dependencies [14e2494]
- Updated dependencies [a48ec1f]
- Updated dependencies [db1205c]
- Updated dependencies [af001c6]
- Updated dependencies [388555e]
- Updated dependencies [6a1bedc]
- Updated dependencies [9a6da77]
- Updated dependencies [9002043]
- Updated dependencies [6ffa227]
- Updated dependencies [439110f]
- Updated dependencies [7b442f7]
- Updated dependencies [2973a57]
- Updated dependencies [e9f2a56]
- Updated dependencies [9002043]
- Updated dependencies [e00ee6d]
- Updated dependencies [78cd278]
  - @agentproto/runtime@5.3.0
  - @agentproto/apps@0.17.0
  - @agentproto/mcp-app-host@0.1.2

## 0.19.1

### Patch Changes

- @agentproto/runtime@5.2.1

## 0.19.0

### Minor Changes

- 5ce6cdc: The Devices view now surfaces offline-host session snapshots: `DaemonClient.getDeviceSessions()` returns `{ sessions, stale?, capturedAt? }` instead of a bare session array, host rows render self-reported labels (`pr=…, repo=…`) in their detail line, and an expanded host whose sessions came from the daemon's last-known-good snapshot shows a "Host offline — last seen sessions (captured N ago)" banner instead of failing.
- 6c1bc10: Add a Devices view: this machine plus every paired device (client/host) from `GET /devices`, with name/role/kind/online status/last-seen/scope, lazy drill-down into a host's remote sessions (`GET /devices/:id/sessions`), and click-through to a session's output tail. Context-menu actions cover rename, revoke (with a confirm dialog), and copy fingerprint.

### Patch Changes

- Updated dependencies [8c5ee51]
- Updated dependencies [5ce6cdc]
- Updated dependencies [2d8c803]
- Updated dependencies [8c03fe2]
- Updated dependencies [d4ac86e]
- Updated dependencies [21a117c]
- Updated dependencies [de2decc]
- Updated dependencies [c463221]
- Updated dependencies [6f53567]
- Updated dependencies [c6e3989]
- Updated dependencies [f3f632a]
  - @agentproto/runtime@5.2.0
  - @agentproto/apps@0.16.0

## 0.18.3

### Patch Changes

- Updated dependencies [3619a5f]
- Updated dependencies [a3ec1d6]
- Updated dependencies [83ffc2d]
- Updated dependencies [54e1f3b]
- Updated dependencies [b7b85d6]
- Updated dependencies [b7b85d6]
- Updated dependencies [4ecd91b]
- Updated dependencies [3dc5a8b]
  - @agentproto/runtime@5.1.0
  - @agentproto/apps@0.15.0

## 0.18.2

### Patch Changes

- Updated dependencies [f731f49]
- Updated dependencies [fee6123]
- Updated dependencies [52e286a]
- Updated dependencies [eba403e]
- Updated dependencies [8277109]
- Updated dependencies [753bfc7]
- Updated dependencies [11e917c]
- Updated dependencies [5b80cb5]
- Updated dependencies [7727cbe]
- Updated dependencies [8518b3f]
  - @agentproto/runtime@5.0.0
  - @agentproto/apps@0.14.0

## 0.18.1

### Patch Changes

- Updated dependencies [651d266]
- Updated dependencies [663f9ec]
- Updated dependencies [639892d]
- Updated dependencies [1f03bf3]
- Updated dependencies [350df7e]
- Updated dependencies [37ca1e3]
- Updated dependencies [b0b5fd5]
- Updated dependencies [a693944]
- Updated dependencies [114d4e9]
- Updated dependencies [8a29038]
- Updated dependencies [c0fed50]
- Updated dependencies [b9f9bb6]
- Updated dependencies [332aebf]
- Updated dependencies [7e38e0a]
- Updated dependencies [9a5730d]
- Updated dependencies [474a1a7]
- Updated dependencies [aa8c64f]
- Updated dependencies [7f50ff6]
- Updated dependencies [632f16a]
  - @agentproto/runtime@4.1.0
  - @agentproto/mcp-app-host@0.1.1
  - @agentproto/apps@0.13.1

## 0.18.0

### Minor Changes

- 8c74864: stdio MCP-server entries now carry `args` and `env` end to end: the ACP schema, runtime tool/HTTP parsing, spawn and restart mount builders, the file-based config converter, and the VS Code client type all forward them instead of silently dropping them. The local-browser plugin additionally exports headless per-session browser helpers (`ensureChromeDevtoolsMcp`, `resolveChrome`, `buildHeadlessBrowserMcpEntry`, …) and `installChromeMcp` gains generic `pkg`/`binName` options.
- de303ee: Session outcome UI: derived-outcome card in the transcript panel (termination, duration, cost, summary, artifact/link chips) and an outcome hint in the sessions list, with a new `openSession` webview message.

### Patch Changes

- 4bcb241: Open session chat in the Integrated Browser with `reuseUrlFilter`, reusing the already-open session-chat tab instead of opening a new tab per session click.
- 65777ee: Keep the reported context window sticky: a cost-bearing usage_update's size is authoritative and no longer downgraded by later inferred frames (claude-agent-acp guesses 200k for 1M models until its first result). The daemon seeds the window from the model catalog at spawn, carries the adapter's `_claude/model` and `sizeInferred` on usage_update events, records `reportedSize` when it corrects a size, and treats a trailing `[1m]` lane hint (`claude-opus-5-5[1m]`) as an explicit window choice — not part of model identity for pricing/alias lookups.
- 4e398a9: Unify the display-mode toggle into `@agentproto/app-client/display-mode`: the panel bridge and the `window.McpApp` bridges now share one installer with host-aware placement (`safeAreaInsets`), theme support, an `optimistic` mode, and `mountToggle` for inline placement. Runtime exports `injectMcpAppBridge` / `MCP_APP_BRIDGE_SCRIPT`; the bridges expose `getHostContext` / `onHostContext` / `displayMode`.
- Updated dependencies [eaa50f8]
- Updated dependencies [0b68419]
- Updated dependencies [c530745]
- Updated dependencies [4bcb241]
- Updated dependencies [556ebef]
- Updated dependencies [8dc2478]
- Updated dependencies [65777ee]
- Updated dependencies [4e398a9]
- Updated dependencies [54983df]
- Updated dependencies [c3314bd]
- Updated dependencies [cd00daa]
- Updated dependencies [7c059bc]
- Updated dependencies [24467af]
- Updated dependencies [582b79c]
- Updated dependencies [965e84d]
- Updated dependencies [579227e]
- Updated dependencies [dc2a7c7]
- Updated dependencies [48da1d4]
- Updated dependencies [8fe9f81]
- Updated dependencies [8c74864]
- Updated dependencies [8514ac6]
- Updated dependencies [ebbb00c]
- Updated dependencies [dc87d79]
- Updated dependencies [e7a2958]
- Updated dependencies [f12f006]
- Updated dependencies [b50e61c]
- Updated dependencies [e412bd8]
- Updated dependencies [a16be06]
- Updated dependencies [add6813]
- Updated dependencies [6c68009]
- Updated dependencies [1e871ec]
- Updated dependencies [5a466d6]
- Updated dependencies [583ee19]
- Updated dependencies [ea5e30d]
- Updated dependencies [5f923bb]
- Updated dependencies [3ad0b83]
- Updated dependencies [6a1dd7a]
- Updated dependencies [dd5bf7d]
- Updated dependencies [9a5d311]
- Updated dependencies [e03a69f]
- Updated dependencies [525f8e8]
- Updated dependencies [bdb5830]
- Updated dependencies [4612eda]
- Updated dependencies [eabdd3c]
- Updated dependencies [476b1ca]
- Updated dependencies [b61405e]
- Updated dependencies [c671e27]
- Updated dependencies [713d8bd]
- Updated dependencies [219e8cf]
- Updated dependencies [f70d919]
- Updated dependencies [1098eb1]
- Updated dependencies [5f0f9d1]
- Updated dependencies [83de717]
- Updated dependencies [515352b]
- Updated dependencies [8de3a66]
- Updated dependencies [05c8b0e]
- Updated dependencies [be22e9f]
- Updated dependencies [ef9f57e]
- Updated dependencies [07e8751]
- Updated dependencies [a519173]
- Updated dependencies [c9e8318]
- Updated dependencies [1e24258]
- Updated dependencies [502f4c9]
- Updated dependencies [3168e74]
- Updated dependencies [8dc445b]
- Updated dependencies [54abf58]
- Updated dependencies [4a68dd5]
  - @agentproto/runtime@4.0.0
  - @agentproto/apps@0.13.0
  - @agentproto/mcp-app-host@0.1.0

## 0.17.3

### Patch Changes

- @agentproto/runtime@3.6.1

## 0.17.2

### Patch Changes

- 7f9497d: Fix internal-derived titles in session display names and route dead native-conversation PTYs to their durable transcript.
- Updated dependencies [7f9497d]
- Updated dependencies [a93da92]
- Updated dependencies [f26e334]
  - @agentproto/runtime@3.6.0

## 0.17.1

### Patch Changes

- 7071f7b: image:replicate generator now accepts both DRF-paginated (`results`) and hand-authored snapshot (`models`) shapes via zod validation; restore @types/vscode engines-floor pin (1.90.0).
- Updated dependencies [f84c972]
- Updated dependencies [f6f2d75]
- Updated dependencies [a169e72]
- Updated dependencies [b8fdbc6]
- Updated dependencies [f6f2d75]
- Updated dependencies [d388a08]
- Updated dependencies [fc14c4c]
- Updated dependencies [bdbe806]
- Updated dependencies [ec66e92]
- Updated dependencies [5380278]
- Updated dependencies [a25a86f]
- Updated dependencies [a373209]
- Updated dependencies [54e8f28]
- Updated dependencies [4b31967]
  - @agentproto/apps@0.12.0
  - @agentproto/runtime@3.5.0

## 0.17.0

### Minor Changes

- 9a59225: Add a `lane` filter (`agents` | `auto`) to `listSummaries` and `GET /sessions/summaries`, and make the sessions webview lane-aware (server-side lane filtering, stale-lane response discard, and reload-after-lane-switch handling).

### Patch Changes

- 974c4dd: Fix standalone app URL encoding: encode scoped appIds per path segment and keep `@` and `/` literal, so deep links read `/apps/@scope/name/ui` while still escaping characters that genuinely need it.
- 13858b8: Fix builtin panels served standalone (`GET /apps/:appId/ui`) hanging on "Connecting to bridge…": `panelBridgeScript` now detects the standalone shape (`window.parent === window` plus a working `window.McpApp.connect`), short-circuits `initBridge()` with a default inline hostContext, and routes `callTool` through the injected standalone app bridge. The postMessage-host path is unchanged. Adds static script assertions in `@agentproto/apps` and real-jsdom coverage in `agentproto-vscode`.
- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [7941fc7]
- Updated dependencies [13858b8]
- Updated dependencies [7473ccd]
- Updated dependencies [ea6757f]
- Updated dependencies [c27f0b8]
- Updated dependencies [42fffb9]
- Updated dependencies [9a59225]
- Updated dependencies [ef59d39]
  - @agentproto/apps@0.11.0
  - @agentproto/runtime@3.4.0

## 0.16.0

### Minor Changes

- 75c050d: Add `agentproto.appPanelMode` setting: render app panels as a direct HTTP iframe at the daemon's standalone app host (`iframe`, for installed apps with a `ui` block) or the existing self-contained srcdoc relay (`srcdoc`, default, works for every app). Apps without a `ui` block silently fall back to srcdoc.

### Patch Changes

- fee0522: Test-only: add runtime capability probes (Seatbelt nesting, loopback bind) so environment-dependent suites skip with a clear reason instead of failing in confined environments.
- Updated dependencies [f83a177]
- Updated dependencies [e759d6d]
  - @agentproto/runtime@3.3.0

## 0.15.0

### Minor Changes

- f70f0bb: Add `agentproto.openSessionInChat` command and `agentproto.sessionView` setting (`chat` | `builtin`), routing session opens to the daemon's Session Chat app UI with silent fallback to the builtin transcript panel.
- c8ee004: Add a `chat-panel` session view: a new `agentproto.openSessionInChatPanel` command and a `chat-panel` option for `agentproto.sessionView` that opens sessions in a webview panel embedding the Session Chat app in an iframe (with a CSP pinned to the daemon origin).
- 9d40066: Add a read-only Activity sidebar webview (`agentproto.activity`) showing the daemon's Activity projection plus PTY terminals and raw command sessions; the Sessions panel no longer carries shell sessions.
- 23eeeed: Adds a compact read-only Work sidebar webview (`agentproto.work`) over the daemon's Task ledger, plus an `agentproto.openWorkBoard` launcher command that opens the installed `@agentproto/work-board` app via the shared app-panels host.

### Patch Changes

- b0e27d1: Adapt DaemonClient to daemon 0.20+ compact-by-default projections: request `{ full: true }` for adapter_list/app_list/catalog_models and renest flat catalog rows into the legacy nested shape via a total client-side compat shim.
- 5734bef: Add a Refresh control to the Activity webview footer (posting the already-handled `refresh` webview-to-host message) and add DOM-level jsdom coverage that executes the real `buildHtml` output.
- Updated dependencies [264c4c7]
- Updated dependencies [2125685]
- Updated dependencies [daf1d09]
- Updated dependencies [764dd75]
- Updated dependencies [39b0ac5]
- Updated dependencies [f81bd81]
- Updated dependencies [5c0acd2]
- Updated dependencies [d3f0e0d]
- Updated dependencies [48a1201]
- Updated dependencies [79991e7]
- Updated dependencies [2f57feb]
  - @agentproto/apps@0.10.0
  - @agentproto/runtime@3.2.0

## 0.14.2

### Patch Changes

- Updated dependencies [32b58b1]
- Updated dependencies [2e1f93c]
- Updated dependencies [84a451d]
- Updated dependencies [d0cd06e]
- Updated dependencies [d034471]
- Updated dependencies [c809f12]
- Updated dependencies [648e789]
- Updated dependencies [2d87474]
- Updated dependencies [834bfb8]
- Updated dependencies [87a2814]
- Updated dependencies [f6561a5]
  - @agentproto/runtime@3.1.0
  - @agentproto/apps@0.9.3

## 0.14.1

### Patch Changes

- Updated dependencies [3baa9b8]
- Updated dependencies [be91d9e]
- Updated dependencies [543c35f]
- Updated dependencies [de87f67]
- Updated dependencies [61415c2]
- Updated dependencies [eb85117]
- Updated dependencies [f500b2d]
- Updated dependencies [54c7c76]
- Updated dependencies [2340e23]
- Updated dependencies [7bb3079]
- Updated dependencies [4829b7a]
- Updated dependencies [f500b2d]
- Updated dependencies [bf5cef3]
- Updated dependencies [1f12336]
- Updated dependencies [81752fa]
- Updated dependencies [2f37e7b]
- Updated dependencies [e30094e]
- Updated dependencies [cfb9790]
- Updated dependencies [f597d0b]
- Updated dependencies [7801cfe]
- Updated dependencies [e6b77a1]
- Updated dependencies [20ef731]
  - @agentproto/runtime@3.0.0
  - @agentproto/apps@0.9.2

## 0.14.0

### Minor Changes

- ee15252: Fix session exit code classification to correctly handle node-pty's `{ exitCode: 0, signal: 0 }` clean-exit shape — `signal: 0` was being misclassified as "a signal fired" instead of "no signal."

  Add row disclosure triangles to the VS Code webview sessions list, enabling collapse/expand of nested subagent hierarchies. Collapsed rows show the busiest descendant status in their dot indicator.

### Patch Changes

- Updated dependencies [a581e76]
- Updated dependencies [a939171]
- Updated dependencies [f9e21fd]
- Updated dependencies [dc7729b]
- Updated dependencies [2498d05]
- Updated dependencies [69a25bd]
- Updated dependencies [ee15252]
- Updated dependencies [672fc7c]
- Updated dependencies [0012980]
- Updated dependencies [5328e9b]
- Updated dependencies [f17e3a0]
- Updated dependencies [d315c0a]
- Updated dependencies [55c8154]
- Updated dependencies [a48dc03]
- Updated dependencies [db90fb3]
- Updated dependencies [d190202]
- Updated dependencies [f6593d4]
- Updated dependencies [49a89ba]
- Updated dependencies [aff7794]
- Updated dependencies [f75ef5d]
- Updated dependencies [3a928c1]
- Updated dependencies [9a489e7]
- Updated dependencies [ce273d2]
- Updated dependencies [c71753a]
- Updated dependencies [3a928c1]
- Updated dependencies [f295874]
- Updated dependencies [bf87d9e]
- Updated dependencies [a04bd29]
- Updated dependencies [fe9a374]
  - @agentproto/runtime@2.12.0
  - @agentproto/apps@0.9.1

## 0.13.0

### Minor Changes

- 8a8ebb5: Mirror the daemon's installed-app registry in the Apps view: group all apps by catalog category, expand each to show bundled agents and workflows, and enable opening manifests and running workflows directly from the editor.
- 3643ce2: Add browser live-view panel and session-routing logic for opening sessions by kind. Introduces `agentproto.openSession` command that routes to the terminal, browser live view, or webview chat panel based on session kind, plus `agentproto.openBrowser` for explicit browser-session opening.

### Patch Changes

- aa377fb: Fix Stop-button regression on live extra sessions. The button click handler now uses the same row pool as the render path, so sessions rendered past the paginated slice can always be resolved when actions are triggered.
- Updated dependencies [1541277]
- Updated dependencies [5171a24]
- Updated dependencies [11b5564]
- Updated dependencies [8215419]
- Updated dependencies [e655351]
- Updated dependencies [dcb0bc5]
- Updated dependencies [2fc4c69]
  - @agentproto/runtime@2.11.0
  - @agentproto/apps@0.9.0

## 0.12.1

### Patch Changes

- 9364d9c: Fix @types/vscode version mismatch by pinning to engines.vscode floor (1.90.0). The automated dependency update had bumped the type package to ^1.134.0, which exceeded the minimum supported VSCode version and broke the package-and-publish CI gate. Since the extension code doesn't use any VSCode APIs newer than 1.90, pinning to the exact floor version maintains compatibility with all declared engines while resolving the mismatch.
- Updated dependencies [47653e3]
  - @agentproto/runtime@2.10.1

## 0.12.0

### Minor Changes

- eeb0209: Add slash-command popup UI for browsing and quickly inserting available harness commands. Users can type `/` at the start of the composer to filter commands by name with keyboard navigation (arrow keys, enter/tab to choose, escape to close). Includes a new optional `availableCommands` field in `SessionDescriptor` mirroring `@agentproto/runtime`, aligned with ACP's `available_commands_update` standard.

### Patch Changes

- Updated dependencies [7a96351]
- Updated dependencies [77ca7ff]
- Updated dependencies [4fa1a02]
- Updated dependencies [f5b462a]
- Updated dependencies [f0c51a7]
- Updated dependencies [d663b35]
- Updated dependencies [12bb9e8]
- Updated dependencies [728205b]
  - @agentproto/runtime@2.10.0

## 0.11.0

### Minor Changes

- b4e0806: Add release indicator status bar showing when a newer @agentproto/cli is available on npm, with configurable poll interval and offline-safe cache fallback.
- 34bbf65: Extract release-check logic from VS Code into `@agentproto/runtime` for code sharing with the CLI. Add `daemon status` release indicator and VS Code update-prompt command with tarball/workspace-specific behaviors.
- f90a383: Add queue management commands and MCP tools for prompt FIFO inspection and control.

  Introduces `agentproto sessions queue <id>` CLI command with flags `--force`, `--deliver`, `--drop` to inspect and manipulate queued prompts after enqueue. Adds four new MCP tools (`session_queue_list`, `session_queue_promote`, `session_queue_deliver`, `session_queue_drop`) with the same semantics. HTTP routes mirror the MCP surface.

  New public exports: `previewPrompt()`, `promptOriginLabel()`, `QueuedPromptView` interface from @agentproto/runtime for after-the-fact queue UI. Origin tracking distinguishes user-initiated queuing from agent/child-sourced prompts. Queue badge ("N queued") shown in CLI and VS Code session listings.

  All three operations are deliberately distinct: promote reorders without interrupting; deliver interrupts and dispatches immediately; drop removes without delivering.

### Patch Changes

- dde599e: Simplify sessions webview layout: merge "Awaiting bg" section into "Quiet" (reducing 6 sections to 5) while preserving visual distinction via amber dot and pulsing bg-task indicator. Replace text label (⏳N) with small ambient pulsing dot after cost tag for pending background tasks.
- 11982fd: Introduce shared dashboard presence classifier (`presenceFor`) to unify session-status rendering across CLI and VS Code. Previously, the CLI sessions table and VS Code tree/webview each derived their own inconsistent status readings. The new four-state model (running/tending/attention/quiet) is driven by a pure, config-aware classifier in @agentproto/runtime, consumed identically by both clients. Fixes status divergence and adds grace-window config (`sessions.attentionDelaySec`, default 60s).
- dcfaa65: Fix text fragment rejoining logic to use only the explicit `partial` flag instead of heuristic `endsWith("\n")` check. This prevents complete text blocks from being incorrectly concatenated when tool calls interleave, which was causing paragraphs to run together (e.g., "…the client.Trial logic…"). The writer's transcript contract emits end-of-message blocks as non-partial records without trailing newlines, making the explicit `partial: true` flag the only reliable glue signal.
- 6372c19: Implement exit-time auto-reclaim for policy-provisioned (implicit) worktrees. When a session spawned under the `"always"` isolation policy without an explicit `worktree` request exits cleanly (merged/fresh, no uncommitted work), its worktree is automatically reclaimed using the same safety-layered classify→re-verify→remove pipeline as `worktree gc`. Caller-explicit worktrees (today's manual-cleanup behavior) are never auto-reclaimed. The feature is fire-and-forget, best-effort only, and never interrupts session teardown.
- b95e23b: Weekly dependency update: bump external dependencies to latest minor/patch versions.
  - @anthropic-ai/claude-agent-sdk 0.3.233 → 0.3.241
  - @ast-grep/napi 0.45.1 → 0.45.2
  - @mastra/core 1.59.0 → 1.61.0
  - @mastra/libsql 1.20.0 → 1.21.1
  - @mastra/memory 1.26.2 → 1.27.0
  - @tanstack/react-query 5.66.0 → 5.102.2
  - @types/react-dom 19.2.4 → 19.2.5
  - @types/vscode 1.90.0 → 1.134.0
  - e2b 2.39.0 → 2.45.0
  - mastracode 0.33.1 → 0.35.0
  - turbo 2.10.10 → 2.10.11

  No code changes; pnpm-lock.yaml updated to reflect new dependency versions.

- Updated dependencies [0097d36]
- Updated dependencies [dfb41f6]
- Updated dependencies [76f2c78]
- Updated dependencies [adebd5b]
- Updated dependencies [1297e7f]
- Updated dependencies [e3ad769]
- Updated dependencies [4ac9d37]
- Updated dependencies [88134e9]
- Updated dependencies [f62f63a]
- Updated dependencies [90411f9]
- Updated dependencies [557c4d0]
- Updated dependencies [007716f]
- Updated dependencies [c48c10d]
- Updated dependencies [34bbf65]
- Updated dependencies [c6b5e41]
- Updated dependencies [7d39ce7]
- Updated dependencies [d5eb115]
- Updated dependencies [f90a383]
- Updated dependencies [11982fd]
- Updated dependencies [8900417]
- Updated dependencies [9191286]
- Updated dependencies [dcfaa65]
- Updated dependencies [baf8570]
- Updated dependencies [7220068]
- Updated dependencies [bdc7d6f]
- Updated dependencies [6372c19]
- Updated dependencies [8a3d53d]
- Updated dependencies [c5016ed]
- Updated dependencies [9953527]
- Updated dependencies [1fd4a15]
  - @agentproto/runtime@2.9.0

## 0.10.0

### Minor Changes

- da57681: Add build identity tracking to CLI and runtime. Captures git SHA and build timestamp at build time, and judges source (workspace vs published) at runtime. This enables operators to distinguish between workspace distributions and published tarballs of the same version via `daemon start`/`status` output and `/health` endpoint.

  New exports:
  - `renderBuild()` from `@agentproto/cli/commands/daemon`

  New optional fields:
  - `DaemonHealthInfo.build`
  - `CreateGatewayOptions.build`
  - `RuntimeHttpServerOptions.build`
  - `DaemonHealth.build` (VS Code)

- 9fe9f66: Fix session lineage handling in the webview: subagents spawned under human chat sessions now stay in the agents lane (nested under their spawner) rather than routing to the auto lane's Tasks group. Orphans and children of machine-origin sessions correctly fall back to Tasks. Includes cycle detection to prevent infinite loops in parent chain traversal.

### Patch Changes

- 3740171: Fix transcript debounce-split bug where mid-word fragments split by interleaved tool-call records would create artificial paragraph breaks. Adds `partial` flag to track explicitly unterminated flushes and updates reducers to rejoin text-delta records that haven't reached newline termination, keeping sentences coherent across tool interactions.
- Updated dependencies [afa1796]
- Updated dependencies [3740171]
- Updated dependencies [d63cd31]
- Updated dependencies [bfd7daf]
- Updated dependencies [1bb03c4]
- Updated dependencies [da57681]
- Updated dependencies [949c6c7]
- Updated dependencies [463d345]
- Updated dependencies [d1b4aa4]
  - @agentproto/runtime@2.8.0

## 0.9.0

### Minor Changes

- a9798c1: Add model status indicators to curated model chips in wallet cards. Users now see colored dots and tooltips explaining why a model is active, inactive, unbillable, or unlisted before spawning. Also moves wallet actions from hover-gated to inline and adds a filter input to the allowed-models dialog for better usability.
- 506f829: Add Auth & Models Explorer — an editable webview for managing auth profiles, wallet curation, and model routing. Features vendor-grouped model allowlists, per-wallet enable/disable, provider connection flows, and local-router upstream link management.
- 0aa54c5: Add interactive permission-ask UI with clickable option buttons. Introduces `resolveQuestion` webview message type for permission responses and updates daemon integration to handle structured permission decisions via toolCallId.
- 59d23d1: Enhance session visibility by tracking watcher metadata (who's watching and what they're waiting for) alongside the watchers count. New optional `SessionWatcherInfo` type captures waiter identity, event, timeout, and attach timestamp. Adds "awaiting-bg" section for sessions with pending background tasks. All changes maintain backward compatibility.
- 231f015: Add native terminal/TUI launching for harnesses and redesigned harness card UI. New `NATIVE_LAUNCH_ARGV` export in runtime maps harness slugs to their launch arguments. VS Code package now shows a wallet badge (replacing manifest facts) for quick navigation to billing providers, adds a Terminal button to spawn native sessions, and supports programmatic auth model focus targeting for direct provider navigation.
- cbe11c2: Fix jcode print arm: add `--ndjson` output format and move `run` subcommand to `bin_args` so composed flags land after it (not before). Add comprehensive jcode NDJSON event mapper with full test coverage. Implement fail-fast TTY handling for interactive setup steps: refuse pre-spawn when stdin is not a TTY, return distinct `EXIT_SETUP_NEEDS_TTY (78)` to surface the condition separately from real failures. Add `needsInteractiveSetup` flag to `AdapterInstallResult` and VS Code install action to offer "Open Setup Terminal" for TTY-blocked installs.
- a0558d4: Add session pinning — a server-persisted, list-visibility-only favorite flag. Pinned sessions sort to the top of `agentproto sessions` table and the VS Code webview's dedicated "Pinned" group. Includes new CLI `pin`/`unpin` subcommands, the `session_set_pinned` MCP verb, HTTP route `POST /sessions/:id/pin`, and dedicated UI in VS Code. Deliberately orthogonal to `keepAlive`, reaper eligibility, and notifications — pin is a quiet, structural sort/display flag with zero operational side effects.
- 140874a: Add optional `provider` field to ACP agent specifications. This allows generic ACP adapters (Mistral Vibe, Google Gemini CLI, Moonshot Kimi CLI) to declare their billing endpoints, enabling clients to link the harness to that provider's wallets even when no model list is declared. The provider is projected through AdapterInfo and integrated into VSCode wallet linking logic.

### Patch Changes

- bbc0495: Add distinct erlenmeyer-flask icon for the Agentproto Lab activity-bar container to improve visual distinction from the CLI mark in the VS Code activity bar.
- 9c27cfe: Improve Sessions webview row presentation: show workspace labels as location tags for in-place sessions (replacing generic "in-place" text), reposition background tasks chip from name line to right side under timestamp, and add hover details showing cwd and isolation posture.
- 42ca610: Add in-band adapter turn-error tracking and refactor session status precedence. Introduces `lastTurnErroredAt` field to distinguish adapter-reported failures (status stays "running") from thrown/rejected streams (status→"error"). Reorders status dot precedence to awaiting > stalled > busy and separates healthy parked-bg sessions from genuinely stuck ones in the status bar.
- 100d074: Wire grok-cli adapter into the CLI package's static CATALOG and VS Code extension's icon mappings. The adapter was previously installable via `agentproto install` but invisible to adapter discovery UI (MCP adapter_list, VS Code Harnesses panel) because it was only found via workspace scan, not the bundled catalog. Adds catalog entry with xAI branding metadata, SVG icon, and adapter icon → file mapping for VS Code.
- bc737ba: Fix: composer stuck on "Sending…" after mid-turn send — clear `isSending` on `queued` ack (regression from #967). UX: "Interrupt & send" now shows whenever the agent is busy and implements stop-and-go behavior (interrupts current turn and sends typed text, or forces the front of the queue when empty). Each queued row gains a per-item "send now" button.
- 4474e5e: Expand terminal launch coverage to every harness with an interactive CLI arm by broadening NATIVE_LAUNCH_ARGV beyond attachArgv's resume-specific gates. Redesign harness card action buttons from platform-font glyphs to crisp SVG icons (conversation bubble + terminal glyph) with title and aria-label for accessibility.
- Updated dependencies [e418ec7]
- Updated dependencies [2e24a7e]
- Updated dependencies [27a22ca]
- Updated dependencies [59d23d1]
- Updated dependencies [2120494]
- Updated dependencies [42ca610]
- Updated dependencies [6b04734]
- Updated dependencies [0b4a84b]
- Updated dependencies [231f015]
- Updated dependencies [4474e5e]
- Updated dependencies [5de8be3]
- Updated dependencies [f96dc2a]
- Updated dependencies [cbe11c2]
- Updated dependencies [a0558d4]
- Updated dependencies [140874a]
  - @agentproto/runtime@2.7.0

## 0.8.0

### Minor Changes

- 337cbfd: Parked-background-task detection, watch/unwatch sessions, watcher visibility.

  **Runtime** (`@agentproto/runtime`, patch):
  - Detect sessions parked with pending background tasks (run_in_background tool calls that end a turn without triggering a wake-up). Emit session:bg-tasks-parked / session:bg-tasks-cleared events; stamp pendingBgTasks count on descriptor.
  - Watcher attach/detach events: emit session:watcher-attached / session:watcher-detached when a blocking wait subscribes/unsubscribes, reporting the watcher count and supervising session id (when the wait came through the scoped orchestrator).

  **VS Code** (`agentproto-vscode`, minor):
  - Watch/unwatch commands: pin an eye on sessions so transitions into needs-you / stalled / parked-bg / failed / done raise toasts (debounced per state). Persisted per workspace; toggleable from tree and command palette.
  - Parked-bg activity state (needs-you > stalled > parked-bg > working > idle) with clock/warning icon, bg-task count in tree description + tooltip, '⏳ N bg tasks' webview chip.
  - Watcher visibility: info banner when a watcher attaches to the session you're watching, user-prompt badges when another session injected the message, and attributed history in the transcript.

- 6565428: Implement functional model restart modal and refactor sessions webview UI for compactness. The model switch now performs an actual session restart with the new model instead of just showing an informational message. Workspace color has been moved to the dot indicator via CSS variable for cleaner layout. Status indicators are condensed to icons and numbers to improve space efficiency while preserving full context via tooltips.
- f1f0866: Add background task UX: mark pending tool calls with `run_in_background: true` as background in the presentation layer, show an amber/brown dot indicator in the sessions panel, render a fixed chip strip in the transcript panel for quick navigation to still-running background tasks, and add a dimmed harness watermark in the bottom-left corner.
- 6e403f8: Add support for task/child sessions in webview grouping. Sessions with `parentSessionId` are now routed to a new "Tasks" subgroup in the auto lane. Also improve SVG rendering for adapter icons in the composer.
- 199324e: Enhance VS Code webview's long-running tool call handling with progressive elapsed time display, smooth label fade animations, intelligent fallback labels for stale tools, and de-alarming of the blocked note. The "$ now:" line now shows contextual information (Watching executor, activity summary, or Working) for steps older than 30 seconds, improving UX for supervision workflows. The blocked note is hidden when the live "$ now:" line already narrates the in-flight step, reducing redundancy. The live "$ now:" line's fade and debounce state is carefully shielded from past chapters, so the animation still fires correctly in multi-chapter books.

### Patch Changes

- 9943466: Fix SVG icon flashing on sessions panel re-render by caching fetched SVG content in memory.
- 59bc722: Three fixes around MCP app panels and session restart:
  - **MCP bridge injection** (`@agentproto/runtime`, `@agentproto/apps`): fix the idempotency check that incorrectly skipped injection for documents consuming `window.McpApp.connect()` — regex narrowed from `/window\.McpApp\b/` (any mention) to `/window\.McpApp\s*=/` (assignments only). Defensive guard in mail-triage UI when the bridge is missing.
  - **Credential re-resolution on restart** (`@agentproto/runtime`): pass `accessProfileRef` to `resolveResumeAuth` so restarting a session that used a named auth profile re-reads the current credential from the keychain instead of falling back to a stale mode-based path.
  - **Restart loading state** (`agentproto-vscode`): show a loading state and disable the restart button while a session restart is in flight; new `restartFailed` webview message resets the state on error.

- ec9efa3: **Hermes nativeTerminalResume gated on Node ≥22.5** — hermes TUI uses node:sqlite which is unavailable on older runtimes; the capability is now computed at import time so restart falls back to ACP agent-cli instead of crashing.

  **augmentWithFsResume backfills adapterSessionId** — when never captured (session killed before ACP handshake), backfill it from filesystem probe so agent restart can attempt ACP-level resume in addition to PTY-native restart.

  **restartAsTerminal opens transcript on fallback** — when restart falls back to agent-cli (no PTY available), open the conversation transcript view instead of the agent-mirror pseudo-terminal.

- b51b58e: **Support shell-based package managers (uv, pip, brew, cargo, go, pipx)** — expand adapter installation beyond npm to handle package managers commonly used in AI/ML workflows. New `parseShellHint` function parses and validates non-npm install commands; only recognized package managers are executed to prevent blind shell injection.

  **ACP adapters can now use `uv tool install`, `pip install`, etc.** — planner detects hint type (npm → shell → unsupported) and adapter install routes handle shell commands with the same safety/timeout guards as npm-global installs.

- c625db3: Refactor webview logo rendering: replace `harnessGlyph` string with structured `AdapterLogo` type supporting both icon files and lettermark fallbacks, enabling richer visual branding for different adapter providers.
- 2c24d6f: Fix by-model-router adapters (hermes, pi, opencode) to stamp the resolved billing gateway onto the session descriptor's `route` field, preventing false "restart required" alerts in the VS Code change-model picker.
- 9943466: Fix SVG icon flashing on sessions panel re-render by caching fetched SVG content in memory.
- 1cb2093: Enhance session resumption transparency by distinguishing "no context available" from "partial context recovered from daemon transcript". The new `ResumeContextDigestResult` interface provides explicit context-availability tracking, enabling callers to display honest restart banners about what was actually recovered.
- 2a124b7: Route child sessions (with parentSessionId) to the auto lane's Tasks group instead of nesting them under their parent. Display adapter SVG icons instead of text slugs in the composer bar for improved UX.
- b5ec52b: Add optional title field to plan events, displayed in VS Code conversation UI. Titles are safely threaded through ACP client translation, runtime event stream, and conversation presenter, supporting both immediate titles and late-binding (title added in subsequent plan updates).
- 41e36f4: Settle orphaned tool calls at turn-end. Adapters like Hermes can end a turn while omitting tool-result events for nested/parallel calls, leaving them stuck in "pending" state in UI consumers. This change synthesizes tool-result events with null values before the turn-end is recorded, ensuring transcript replay sees completed tool cards.
- e2dd0e4: Preserve rendered Markdown structure in the VS Code webview pause card, allowing rich formatting like code blocks, lists, and links to remain visible and interactive instead of being flattened to plain text.
- Updated dependencies [996ec8e]
- Updated dependencies [c17620e]
- Updated dependencies [33e97d3]
- Updated dependencies [d22fec5]
- Updated dependencies [af936f8]
- Updated dependencies [59bc722]
- Updated dependencies [337cbfd]
- Updated dependencies [ec9efa3]
- Updated dependencies [b51b58e]
- Updated dependencies [2375019]
- Updated dependencies [6fba2b9]
- Updated dependencies [82ca9e6]
- Updated dependencies [c1e1807]
- Updated dependencies [2c24d6f]
- Updated dependencies [ce6352b]
- Updated dependencies [57dec3b]
- Updated dependencies [1cb2093]
- Updated dependencies [a6b06b2]
- Updated dependencies [be06061]
- Updated dependencies [bd990d1]
- Updated dependencies [dde641e]
- Updated dependencies [66a6446]
- Updated dependencies [4b20f1e]
- Updated dependencies [c3dbdc4]
- Updated dependencies [435a6f2]
- Updated dependencies [b5ec52b]
- Updated dependencies [41e36f4]
- Updated dependencies [9d76f08]
- Updated dependencies [16e4304]
- Updated dependencies [16e4304]
  - @agentproto/runtime@2.6.0

## 0.7.0

### Minor Changes

- c4102d1: Add installed app UI panel support: new tree view for discovering daemon-installed apps that ship a UI, webview panels to host app UIs (via MCP resources/read), and commands to open/refresh apps. Introduces DaemonClient methods listApps(), appToolCall(), and readResource() to support MCP-Apps protocol.

### Patch Changes

- 69e97d9: Documentation sync: version bumps, turn-liveness watchdog config details, UI surfaces/artifacts/dev-launch config examples, and agentproto-apps-sync binary documentation.
- 0dea138: Remove stale hero element from empty state when real conversation turns arrive. Fixes a bug where the "Ready when you are" message persisted after the first message.
- Updated dependencies [36e19c3]
- Updated dependencies [f8b9c73]
- Updated dependencies [6e1fcf3]
  - @agentproto/runtime@2.5.0

## 0.6.0

### Minor Changes

- a2ed47d: Add live auth & model configuration map visualization to VS Code extension. New webview shows harnesses, their reach to providers, and wallet/endpoint relationships with computed edge classification (native/via-router). Includes new type fields on HarnessProviderCapability and HarnessCapabilities for billing endpoint and API mode information.
- 7f98884: Add session visibility tracking: ephemeral watcher counters surface how many supervisors are actively monitoring a session, and lineage carry-forward ensures sessions maintain their source channel through restarts.
- a836e66: Wallet-first revamp of auth-related UI surfaces. Auth Profiles webview renamed to "Wallets" and refactored to group profiles by provider via the Auth & Model Map's single-source-of-truth `buildProviders()`/`accessKind()` logic — eliminating duplicate classification across four surfaces. Harnesses webview now displays manifest facts (interface spoken, route, base_url acceptance) and per-provider reach via `buildAuthModel()`, ensuring parity with the map. Auth Settings consolidated into Wallets view for curation editing and model removal, leaving Auth Settings as a redirector to the two surfaces that replaced it. All mutation flows (connect, enable, disable, delete, set models) use only existing DaemonClient endpoints.
- c58b9fe: Implement turn-liveness watchdog: detect mid-turn agent-cli sessions with dead adapter streams.

  The daemon periodically sweeps every BUSY agent-cli session and, for one that is mid-turn, NOT legitimately blockedOn a subagent/command, and has had no adapter activity for longer than the configured threshold (default: 5 minutes), stamps `stalledSinceMs` on the descriptor and emits `session:stalled` — surfacing a dead adapter stream (network drop, hung child) that would otherwise sit indistinguishable from healthy long work. Detection and observability only; never auto-kills or restarts. Threshold configurable via `daemon.turnStallAfterMs` config or `AGENTPROTO_TURN_STALL_AFTER_MS` env var (DEFAULT ON, opt-in-to-disable). VS Code displays the stall flag (⚠ badge) when the daemon confirms, with a tooltip showing the silent duration.

- 542f7c4: Add chip-pickers support for session effort switching and restart-with-overrides. Introduces three new daemon client methods: `setSessionEffort()` for live effort changes, `setSessionPosture()` for live posture/mode changes, and `restartSessionWithOverride()` for restart-bound axis switches (wallet, harness, route). Includes pure-logic module (`chipPickers.logic.ts`) for testable decision-making on which axes switch in-place vs require restart. Adds effort chip to composer bar with proper conditional display and comprehensive test coverage.
- a7f897a: Dim the route chip when only one gateway is valid, preventing no-op clicks. Adds `isRouteSwitchable()` utility function (reuses `resolveRouteRows` for consistency) and UI-computed `routeSwitchable` flag to `SessionDescriptor`. The controller caches the model catalog and stamps the flag before posting session updates, allowing the composer's route chip to settle into its dimmed/active state. Backward compatible (routeSwitchable is optional); catalog fetch is defensive fire-and-forget.

### Patch Changes

- f5a3584: Enhanced file link resolution with robust fallback strategies: sanitization of decorated paths, multi-stage resolution (direct → sanitized → suffix matching → basename), and QuickPick for multiple matches. Adds graceful binary file handling via vscode.open fallback. Fixes working row visibility in book view to avoid duplication with live chapter status. Improves empty conversation display with session identity hero showing harness, model, mode, and wallet. Includes post-layout re-measure for message clamping to avoid spurious expanders on first paint.
- 2d9befc: Add session visibility features for parent-child session hierarchies: `childrenBusy` field counts descendant sessions mid-turn, enabling UI to show idle parents as "delegating" rather than truly idle; also adds "parked" state for idle sessions with watchers.
- a0bba97: Refactor conversation chrome with new pure helpers for webview injection. Add `formatCostShort`, `contextRingLevel`, `titleStatusState`, and `projectPlan` functions to support improved plan rendering (collapsible done summary, failed visibility, upcoming windowing), threshold-based context ring coloring, title status dot visibility states, and two-decimal cost display with hover precision.
- Updated dependencies [1d3cbc2]
- Updated dependencies [7f98884]
- Updated dependencies [2d9befc]
- Updated dependencies [c58b9fe]
- Updated dependencies [4b73e28]
- Updated dependencies [b098b52]
- Updated dependencies [c48defd]
  - @agentproto/runtime@2.4.0

## 0.5.0

### Minor Changes

- e578324: Implement Design B — attention-first sessions webview redesign. The seven status tabs are replaced by five fixed-priority attention sections (Needs you → Running → Attention → Quiet → Earlier). Navigation collapses to two axes: a project rail (All + one chip per workspace with "awaiting" indicators) and an Agents/Auto segmented control for human- vs machine-origin session filtering. Auto lane groups into Gate reviews, Crons, and Commands, with consecutive cron runs collapsing into a single row with a count. Supports progressive loading via GET /sessions/summaries for bounded first paint.
- b8da097: Brand icon, activity-bar glyph, and comprehensive Marketplace README — extension icon (256×256), updated VS Code activity-bar icon using CLI brand mark (chevron + block cursor), and rewritten README for user onboarding and discovery.
- 568a5b7: Dissociate user asks from agent chapter titles; add pop-out feature for wide narration blocks (tables, code) in book view; fix pause-card race condition when awaitingInput lingers during active work.
- 7a2e2f0: Add archived session toggling, watched session indicators, subagent nesting with depth-based indentation, and improved activity preview text generation with markdown stripping and system-line filtering to the VS Code sessions webview.
- 5f2ebb8: Add prompt provenance tracking to transcript records and webview, enabling accurate attribution of supervisor-orchestrated turns. When one agent session prompts another (via `agent_prompt` or spawn with `initialPrompt`), the originating session ID is now recorded as the turn's source and displayed in the conversation UI as "SUPERVISOR ASKED" instead of "YOU ASKED". The feature is backward-compatible: existing transcripts and API call sites are unaffected, and source fields are optional everywhere.
- e5f5b80: Enhance session search to use token-AND semantics: each whitespace-separated token in the query must appear (case-insensitive substring) in the session's label, command, cwd, or id. Query tokens are independent of order, and an empty or whitespace-only query matches all sessions. This provides a better UX for multi-word searches (e.g., "build sales" now returns sessions matching both "build" AND "sales", not just the literal phrase).
- 88aee63: Add a color picker UI for workspace colors in the Sessions webview. Users can now click the swatch on a workspace chip to override its color via a popover with arrow-key navigation, Enter/Escape keyboard support, and click-outside dismiss. Colors persist via VS Code globalState and hydrate on extension startup. Includes comprehensive type-safe validation, accessibility features (ARIA labels, roving tabindex), and end-to-end tests.
- 87b89f4: Add autolinking for URLs and file paths in transcript webview. Bare URLs (http/https/file), markdown-style links, and file paths with `:line` citations are now clickable — external URLs open in the browser, file paths open in the editor.

### Patch Changes

- 68432a2: Add GFM pipe table support to the transcript markdown renderer. Tables support alignment markers, inline formatting inside cells, and properly handle escaped pipes and pipes inside code spans.
- 13c7b9e: Add conversation book view — a redesigned reading surface that groups conversation turns into chapters (split on user prompts) with folding, duration tracking, and step aggregation. The book is the default view for structured sessions; users can toggle back to the raw transcript via a header button. All book logic is pure, testable, and injected into the webview alongside existing helper modules.
- 8d025e4: Fix markdown block rendering in conversation book by adding CSS for structural elements (paragraphs, lists, code fences, blockquotes, headings, tables) and correct chevron alignment.
- 2df0213: Replace stop-lookalike glyph with archive-box SVG icon in the Sessions webview archived toggle button. The ▣ character was visually similar to the stop button (square in circle), causing user confusion. Now uses the proper ARCH_SVG icon instead.
- 3a16ea2: Improve plan block rendering with hanging-indent markers, state-specific color coding, and progress tracking. Separates marker and content into distinct elements for better accessibility and styling control.
- fab3bfa: Refactor the "show archived" toggle to switch between mutually exclusive views (archived-only vs. active-only) instead of merging archived rows with active rows. Updates UI labels and aria-labels to reflect the new semantics, and adds empty-state messaging that adapts to the current view mode.
- 1bce78e: Persist permission resolution in the durable transcript so the conversation UI can display resolved permissions and clear the "Awaiting your decision" state. Permission-resolved events are keyed by toolCallId to correlate with their originating agent-prompt asks.
- Updated dependencies [29acda3]
- Updated dependencies [a26d527]
- Updated dependencies [5f2ebb8]
- Updated dependencies [1bce78e]
  - @agentproto/runtime@2.3.0

## 0.4.1

### Patch Changes

- 3e187e5: Add Google Antigravity adapter and extend print-arm event mapper.
  - **New adapter: @agentproto/adapter-antigravity** — AIP-45 print/headless adapter for Google Antigravity's `agy` CLI (a multi-model coding agent supporting Gemini, Claude, GPT-OSS). Includes auth documentation (OS keyring + Google Sign-In), sandbox policy, and model/option configuration.
  - **Print-arm event mapper extension** — Added `antigravity-stream-json` event schema handler to support `agy`'s custom wire-event taxonomy (discriminated by `event` field, nested `conversation_id`, incremental `text_delta` fragments). The mapper handles text streaming, tool calls, tool errors, usage tracking, and session resumption via `--conversation <id>`. Supports single wire lines that fan out to multiple StreamEvents (e.g., a tool step's terminal DONE carries both call and result).
  - **Type safety** — Introduced `PrintEventSchema` type to union all supported event taxonomies; updated Zod schema validation to include `antigravity-stream-json`.
  - **Catalog entries** — Added antigravity to the CLI adapter catalog; also included two new ACP generic agents (Mistral Vibe, Kimi CLI) with their VS Code lettermark overrides.

- 9a29a4c: Redesign Harnesses webview UI: stable action buttons (Install/Installing…/▶ Start) with optimistic state management and keyboard accessibility. Replaces hover-swapping pattern. Adds comprehensive DOM-level test coverage.
- Updated dependencies [48b4302]
- Updated dependencies [087f0ea]
- Updated dependencies [5e75a57]
- Updated dependencies [2962637]
- Updated dependencies [2b379e9]
  - @agentproto/runtime@2.2.0

## 0.4.0

### Minor Changes

- f37fe7a: Add origin-based session filtering and separate machine-origin sessions in the status bar and tree view. Introduces `agentproto.hideMachineSessions` setting (default: true) to suppress automated gate-review sessions by default while keeping them visible in a separate status-bar segment and tree icon with "verified" icon instead of "plug".

### Patch Changes

- 8228d88: Add dep-bump reclaim exemption for worktree GC: safely promote clean, unpushed worktrees from `hold` to `reclaim` when all commits are mechanical dependency bumps (subject and cumulative diff validation). Addresses storage bloat from recurring automated dependency-bump worktrees piling up as permanent holds. Includes comprehensive test coverage and applies re-validation at apply time (layer 2).
- Updated dependencies [c825a12]
- Updated dependencies [832870d]
- Updated dependencies [c1399f3]
- Updated dependencies [8228d88]
- Updated dependencies [678bc1a]
- Updated dependencies [980276e]
- Updated dependencies [df10f28]
- Updated dependencies [6280066]
- Updated dependencies [b99245b]
- Updated dependencies [fd3e287]
  - @agentproto/runtime@2.1.0

## 0.3.0

### Minor Changes

- 15e15db: Add context-continuity policy, structured checkpoints, and fresh continuation for long-running agent sessions.
  - Resolve context-continuity policy (manual / ask / auto) with configurable warn/compact/continue-fresh/hard-stop thresholds.
  - Build and persist bounded structured checkpoints next to the source session's events.jsonl.
  - Spawn a fresh continuation session with the same adapter, model, route, access, posture, cwd, and MCP servers, linked via `continuedFrom`/`continuedTo`.
  - Add MCP tools: `session_context_status`, `session_checkpoint`, `session_compact`, `session_continue_fresh`.
  - Surface compact and continue-fresh actions in the VS Code sessions panel.

- 7f6dc85: Add terminal location management: users can now toggle terminals between editor and panel views via a new `moveTerminalLocation` command in the terminal title context menu. Integrates a new `openTerminal` webview message type to switch from conversation view to terminal view (WP1–WP3).
- fa8fcd2: Add terminal location management: users can now toggle terminals between editor and panel views via a new `moveTerminalLocation` command in the terminal title context menu. Integrates a new `openTerminal` webview message type to switch from conversation view to terminal view (WP1–WP3).
- ce4a613: Add session isolation tracking and "Copy Session ID" command to VS Code extension. Sessions tree now displays worktree vs. in-place context with branch glyph (⑂), replacing redundant workspace names. New optional `worktreePath` and `worktreeId` fields on SessionDescriptor mirror the runtime's session metadata. New exported functions `worktreeName()` and `isolationLabelFor()` enable platform-agnostic worktree identification.
- f13dfe8: Extract pure rendering logic from transcript panel chrome into testable functions (`harnessGlyph`, `accessIdentity`, `contextGauge`), enabling reuse and unit testing of UI helpers. Add new header glyph icon for harness identity, replace segmented view toggle with single terminal button, display context-window gauge as visual ring with color levels (FIX 2/5), and move auth identity to cost popover for better header space efficiency (FIX 3/4).
- a3deef9: Fix session display name precedence: derived titles now outrank spawn labels

  Introduces a `renamedByUser` flag to distinguish user-renamed labels from spawner-supplied labels. This allows the derived title (first sentence of the first prompt) to outrank spawn labels in the display precedence, preventing slugs like "auto-title-precedence-fix" from shadowing useful titles. User-explicit renames still win.

  Breaking compatibility: None. Sessions persisted before this change treat an absent `renamedByUser` flag on a labelled session as "user-renamed" to preserve prior edits; only new spawns stamp the flag explicitly.

- 61b23e0: Implement adapter installation API for harnesses: add `POST /adapters/:slug/install` HTTP route and `adapter_install` MCP tool to install not-yet-ready agent CLI adapters. Supports both acp-catalog CLIs (npm-global) and first-party workspace adapters (manifest install pipeline). VS Code extension UI integration with context-aware install button for installable harnesses.
- 7d54bba: Add scriptable login flow for Anthropic subscription authentication. Users can now run `claude setup-token` directly within the VS Code extension to generate tokens, improving UX and reducing manual token-finding steps. New exports: `loginCommandFor()` and `credentialSourceChoices()`.
- e40554c: Add `agentproto.setSessionAccessProfile` command to change which auth profile (wallet) an agent-cli session bills against. Access is a restart-only axis per SPEC §4.3, so the command drives `session_restart` with an `access` override. Includes proper handling of live sessions (kill-first to avoid duplicates) and profile eligibility filtering reusing the sessionConfig resolver.
- 7249ba1: Add `agentproto.configureSession` command for per-session configuration. Renders dynamic chip strip from daemon capabilities (model, effort, route, access, posture, context profile) as interactive quick pick. Live chips (model/effort/native posture) switch via daemon verbs; restart-only chips apply via `session_restart` with override. Includes proper model↔route trap detection, profile eligibility tracking, and advisory posture labeling (SPEC §6).
- 95aafd4: Add support for user-saved presets in the VS Code extension. Users can now quickly spawn sessions using frequently-used configurations saved to ~/.agentproto/presets.json, with preset selection integrated directly into the spawn quick-pick menu. Includes graceful degradation on older daemons and comprehensive error handling.
- 645279d: Add support for source-backed auth profiles — named profiles that resolve credentials fresh from self-refreshing sources (e.g. `claude-code-oauth`) instead of storing a static secret. Session spawn resolves source-backed profiles via Mode 3 credential resolution on every spawn; session restart explicitly rejects them (out of scope for restart, follow-up planned).
  - `AuthProfile.credentialRef` now optional, new mutually-exclusive `source` field
  - `validateCreateInput` enforces exactly one of `credential`/`source` for oauth-bearer, requires `credential` for api-key
  - Session spawn: source-backed profiles resolve fresh credential each time via `resolveSubscriptionCredential`
  - Session restart: source-backed profiles fail loud with `RestartOverrideError`
  - New tests: profile provisioning with source, session spawn with source, restart rejection of source

- 8f212e5: Add comprehensive auth profile management: split presets into connected/unconnected states with one-click connect, show models each wallet can bill, and enhance spawn wizard to properly handle gateway models with explicit route + access resolution.
- 295f137: Add posture (mode) and access profile (auth/wallet) chips to the transcript composer bar. Users can now click these chips to open the unified session config picker and switch posture or access profile mid-conversation. The new `postureLabel()` helper renders both canonical and harness-mode postures as strings. UI fallback labels ("posture?", "no wallet") are always visible to indicate these fields can be configured, improving discoverability.
- 26df22b: Add "Stopped" and "Failed" status filter options to the sessions tree view, refactored to use the activity classification system (`activityFor`) for clearer semantics and correct handling of edge cases like sessions killed mid-turn vs. idle after completion.
- d0fff6c: Add resume-in-place affordance for daemon-restart recovery: new `agentproto.resumeSession` command that sends a plain prompt to the same session id (distinct from restart which mints a new id). Includes new `SessionDescriptor` fields `endedReason` and `interrupted` to distinguish resumable ghosts from ordinary terminal rows, with UI surfaces for interrupted-turn notices.
- 8c4661b: Add "Use My Existing Claude Code Login" — a source-backed auth profile that reuses your local Claude Code subscription without pasting a token (resolved fresh on every spawn), plus an activation-time auto-adopt policy (`agentproto.autoAdoptLocalLogin`: auto | ask | off). Codex/Gemini are deferred: the subscription-source mechanism needs an adapter with an `authSubscription` bearer env, which only claude-code provides today.
- 05f85ac: Add "Save as Favorite" functionality to capture and reuse preferred spawn configurations. New HTTP routes (POST/DELETE /user-presets) enable favorites authoring from VS Code, storing user presets with pinned spawn axes (adapter, model, route, effort, context) and location (cwd, skills) in ~/.agentproto/presets.json. Favorites are displayed in the spawn picker with star icon, enabling zero-input re-spawn with their pinned values.
- 8d20b7e: Dynamic session activity line: secondary, auto-regenerating label showing what each session is doing now. Regenerated on turn-end from heuristics (ANSI-stripped last assistant/tool line + lifecycle state); frozen for human-renamed sessions; throttled to ≥60s interval. Displayed as the leading segment of the sessions tree row (sidebar-truncated to 72 chars) and in full in the tooltip.
- c3e357b: Add daemon configuration UI surface (`agentproto.showDaemonConfig`) — a QuickPick that displays and edits daemon behavior knobs (`resumeSessionsOnBoot`, `idleReapAfterMs`) directly from VS Code, with live-vs-persisted reconciliation and restart-pending detection. Also extend `DaemonHealth` type with optional fields for the two behavior knobs surfaced by `/health`.
- 733221d: Add "Group By Origin" feature to sessions panel. Sessions can now be grouped by their source (Claude Code desktop, VS Code extension, cron, etc.) via a new toolbar toggle. When enabled, this grouping takes precedence over workspace grouping. Children nest under their root's origin group regardless of their own origin. New origins render under their raw slug without code changes.
- f3f5e82: Implement WS4 phase 2: model picker UI for auth profile curation. Adds pure picker logic functions with comprehensive tests, VS Code command flows for opening the model picker and toggling individual models, and webview rendering for model chips with removable toggles. All model data is sourced from the catalog_provider_models read tool without hardcoded values.
- f3f5e82: Implement WS6: credential discovery scanner + first-run onboarding flow. Adds `auth_discover_credentials` (read-only scan of local credentials), `auth_profile_import` (materialize discovered credentials into profiles), and onboarding wizard. Two security invariants verified: never returns secret values (sentinel test), never throws on malformed source (per-source warn+skip). All five discovery origins supported (Claude Code, Codex, Gemini, env, hermes-config). New optional `origin` field on AuthProfile stamps the import provenance.
- 70bfab0: feat(runtime): expose session-story-panel module in package exports

  feat(vscode): live session-story webview panel with "Open story" command

  Reuses SESSION_STORY_PANEL_HTML from @agentproto/runtime byte-for-byte inside a VS Code webview panel (srcdoc iframe relay pattern). Adds agentproto.openStory command to open any session's live timeline, wired into the spawn wizard and session tree context menu.

  The panel drives itself over JSON-RPC 2.0 postMessage, calling session_list/agent_export/agent_prompt via StoryPanelController — a testable bridge mapping the panel's three tools onto DaemonClient.

- f3f5e82: Add profile enable/disable (WS2), per-model curation (WS3), and server-side credential identity display (WS5) features.

  **WS2 — Whole-profile disable**: New `disabled?: boolean` field on `AuthProfile` and `setAuthProfileEnabled()` function enable/disable a profile entirely, dropping all its models to non-runnable. The `eligibleProfiles()` predicate skips disabled profiles at the endpoint/method gate.

  **WS3 — Per-model curation**: New `models?: ModelCuration` field on `AuthProfile` and `setAuthProfileModels()` function restrict a profile to specific models via an allow-list. Curated profiles stay endpoint-eligible but only their chosen refs become runnable. The curation filter is applied downstream in the catalog join.

  **WS5 — Credential identity**: New `credentialIdentity()` function computes a read-only identity (fingerprint + last4 tail) server-side from the keychain, never exposing the secret. `auth_profile_list` MCP tool output now includes key status (`stored` / `self-refreshing` / `unavailable`) and identity for stored secrets. VS Code UI displays the tail and fingerprint in the profile row.

  All changes maintain backward compatibility: absent `disabled` means enabled; absent `models` means mode "all". Profiles without these fields parse and round-trip byte-identically to pre-feature versions.

- 56177fa: Refactor session grouping from two independent boolean toggles to a single multi-choice setting. Add new status-based grouping dimension (Awaiting you / Live / Failed / Stopped / Done) alongside existing workspace and origin grouping modes. Introduce three new commands: `setSessionGrouping` (QuickPick selector), `expandAllSessions` (bulk-reveal groups), and `cleanEndedSessions` (bulk-archive). Maintain backward compatibility via deprecation migration from `groupByWorkspace` / `groupByOrigin` settings to new `sessionGrouping` enum.
- 6c1c6e3: Add hot-reload functionality for local model packs (packs.local.json). The llm-endpoint proxy now validates pack configurations and exposes a POST /v1/packs/reload endpoint for live reloading without a restart. The VS Code extension gains a "Reload Local Router Packs" command with tree-view integration and field-scoped error feedback.
- 924cbf6: Add upstream credential linking and live testing:
  - **@agentproto/llm-endpoint**: New API for per-upstream credential status (describeUpstreamStatus, collectUpstreamStatuses, testUpstream) and HTTP routes (GET /v1/upstreams, POST /v1/upstreams/:provider/test).
  - **@agentproto/runtime**: New llm-endpoint-links-store for persisting upstream→profile links to ~/.agentproto/llm-endpoint-links.json, and new MCP tools (llm_endpoint_set_upstream_link, llm_endpoint_list_links).
  - **agentproto-vscode**: New "Upstreams" tree grouping with inline test and link actions, profile picker QuickPick, and pending-restart annotations when persisted links haven't been applied yet.

  Users can now map LLM provider upstreams to named auth-profiles (instead of bare env keys), manage those links via MCP, and test them live to verify credentials resolve correctly.

- 91741b3: Add opt-in supervisor crash-notification (crash-detect PR-4): parent sessions can now receive direct in-band `[child-crashed]` notices when their children crash by setting `notifyParentOnCrash: true` at spawn time. Notices are enqueued immediately for idle parents and queued for delivery at the next turn for busy parents, ensuring no interruption of in-flight work. Complements the existing external webhook notification path.
- 565bb7b: Add opt-in Sessions webview panel — a modernized alternative to the tree view with a pinned filter input, status tabs, two-line rows, harness/model glyphs, subagent nesting, and an open-in-tab indicator. Controlled via `agentproto.sessionsView` config (enum: "tree" | "webview", default: "tree").
- a5f04b8: Add optional webview-based panels for Harnesses and Auth Profiles as alternatives to TreeView panels, with adapter logos, inline actions, and collapsible sections. Both are opt-in via configuration and default to the existing tree views for backward compatibility.
- d5e2dc3: Add route-aware model selection to the VS Code extension. The change model picker now shows which route (gateway/provider) each model uses and flags cross-route switches as restart-required. A synthetic "Change route" row delegates to the new `configureSessionAxis` command for independent gateway selection. Refactor sessionConfig.ts to support targeting a specific configuration axis.
- cae88ed: Add support for explicit authentication headers in daemon client configuration. Enables cookie-based and other auth schemes (e.g., for attached sandbox authentication) via the new `agentproto.authHeaders` setting, which takes precedence over bearer tokens.
- 80559f3: Add harness pre-selection to spawn flow, inline dialogs for auth profile management, and unread indicators for completed sessions. Fixes CSP source handling in webview panels.
- 2ac5141: Add Configuration Lab webview panel for pre-spawn configuration preview. New features include:
  - `harnessCapabilities(adapter?)` daemon API method for fetching harness capabilities
  - New types: `HarnessCapabilities`, `HarnessProviderCapability`, `HarnessModelDiscovery`, `HarnessApplicationContract`, `ConfigurationLabSnapshot`, `ConfigurationLabAxisOptions`, `ConfigurationLabIssue`, `ConfigurationLabEffectiveField`, `ConfigurationLabSelectionInput`, `ConfigurationLabRawData`
  - New `agentproto.configurationLab` webview view with Configuration Lab UI
  - New `agentproto.openConfigurationLab` command to open the Configuration Lab
  - New activity bar container `agentprotoConfig` ("Agentproto Lab")

  The Configuration Lab lets users preview and configure harness, model, route, auth profile, posture, and effort settings before spawning an agent session, with validation feedback and effective configuration display.

- 4bdea9f: Add per-model provider and adapter-level route selection to support free-routing adapters. This enables adapters like claude-sdk to offer models across multiple billing gateways while preserving money-safety for fixed-provider and derived-from-model adapters. Includes catalog widening logic to emit gateway routes only for adapters that can reach them, plus UI fanout for independent route choice on launch-menu drill-down.
- 0a5e064: Add daemon connection state tracking to VS Code extension for improved first-run UX. Users now see a clear "connecting" state while awaiting the daemon, and an actionable "unreachable" screen if the daemon is not running. Exports `DaemonConnectionState` type and adds `connectionState` getter to SessionStore.
- 88c4cf3: Unify the VS Code sessions webview into a single continuous list with a sticky workspace selector and per-row workspace tags. Rows now show deterministic workspace colors, lifecycle actions (Stop for live sessions, Archive/Unarchive for terminal sessions), and an archived style. Status tabs and the active-session indicator are preserved from the existing tree semantics.

### Patch Changes

- bb63cf2: Fix Codex native OpenAI launch contract. A fixed-provider adapter (e.g. codex with `provider: "openai"`) matched against its own native gateway preset (`route.gateway: "openai"`) is now treated as a direct route: subscription mode stays eligible, the preset `base_url` is dropped, and no `base_url` option is injected. Non-native gateway presets and custom third-party routes remain unsupported for such adapters and are rejected at spawn time; the Configuration Lab filters them out of the route list.
- 66d34c2: Configuration Lab route/auth axes now resolve canonical catalog routes and eligible profiles per harness semantics. Fixed adapters like Codex surface their native OpenAI route and profiles; derived-from-model adapters like MastraCode no longer show misleading "unset" axes when defaults are auto-resolved.
- 93e6309: Declare MastraCode's model-derived api-key auth contract and enforce it in catalog/session eligibility.
  - `@agentproto/adapter-mastracode`: adds `modelDerivedApiKey: true` so the runtime knows its direct-route API keys derive from the chosen model; the capability strategy now reports each provider's wire protocol (`apiMode`) and never claims subscription support.
  - `@agentproto/driver-agent-cli`: accepts `modelDerivedApiKey` in the AIP-45 manifest schema.
  - `@agentproto/runtime`: `buildCatalogModels` now includes api-key profiles for adapters that declare `modelDerivedApiKey`, matching `spawnEligibilityManifest`.
  - `agentproto-vscode`: Configuration Lab surfaces the corrected MastraCode eligibility (api-key profiles only; no Anthropic subscription defaults).

- 36d953e: Add Harnesses and Auth Profiles sidebar views with supporting type updates and spawn wizard refactoring. Removes preset selection from spawn flow in favor of sidebar integration.
- 6a0fdaf: Unblock agent-cli→terminal harness switch via recoverable resume id fallback. Live claude-code sessions can now switch to terminal using the daemon's fs-based resume recovery mechanism, even before graceful-exit metadata is available. Also remove hermes from supported adapters since it lacks a pty-native restart strategy.
- 3865de6: Add file-based ("external") subscription login support for Codex and future adapters (Gemini). File-based subscriptions have the CLI read its own login file (~/.codex/auth.json), so the daemon injects NOTHING and only scrubs conflicting api-key environment variables, maintaining the money-safety invariant that no OAuth bearer is ever written to an api-key channel.

  Includes:
  - New `authSubscription: { external: true }` shape in adapter manifests for CLI-resident login files
  - `verifyLocalLoginPresent()` function to fail-loud on missing external login before spawn
  - Comprehensive test coverage for both profile-based and config-based spawn paths
  - VSCode UI integration for "Use my existing Codex login" option
  - Documentation explaining both bearer-injection (Claude Code) and file-based (Codex/Gemini) shapes

- 2ef3bd1: Add native `@agentproto/adapter-gemini` AIP-45 adapter for Google's Gemini CLI in ACP mode, with file-based subscription auth ("use my existing Gemini login" via ~/.gemini/oauth_creds.json). Includes comprehensive spawn and auth resolution tests, VSCode profile flow integration, and catalog entry.
- 1f1bc8a: Refactor spawn picker to harness-first drill-down with quick-entry support. Fixes combinatorial picker explosion by collapsing product×route combinations into one row per product on its best route, then narrowing model selection by chosen harness. Quick-entry picker shows saved favorites and recent spawn combos for power users; falls back to harness drill-down for new users. Includes manifest fallback for old daemons without `/catalog/models`.
- a88a78b: Fix model routing for multi-vendor gateways (OpenRouter/Requesty) by introducing route-identity suffixes. Add bare-product curation tolerance for existing allowlists on direct routes. Export a new `@agentproto/runtime/catalog-models` subpath for the vscode picker's unroutable-model warning.
- c0bcb04: **fix(vscode):** Improve auth profile command UX by renaming "Configure Auth Profile" to "Add Auth Profile" with a plus icon, and dedupe the refresh button from views with dedicated refresh commands.
- 4c441a3: Add Local Router UI and daemon client methods for endpoint lifecycle control. The Local Router appears as a top-level tree node in the auth profiles view, showing the daemon-supervised `@agentproto/llm-endpoint` proxy sidecar's lifecycle status (running, starting, stopped, error). Users can start/stop the proxy via context menu, and when running & healthy, the tree expands to show discovered models with catalog pricing cross-referenced. Three new daemon MCP verbs enable this: `llm_endpoint_status`, `llm_endpoint_start`, and `llm_endpoint_stop`.
- 04f495f: Add `keepAlive` flag to allow sessions to opt out of idle-reaper auto-retirement. Sessions with `keepAlive: true` are never reaped regardless of idle time, useful for supervisors that legitimately park waiting on children or scheduled wakes. Configurable at spawn time via `agent_start`'s `keepAlive` parameter or toggled later with the new `session_set_keepalive` MCP tool. Persists across daemon restarts.
- 4e8640f: Implement restart-scheduler (PR-2 of crash-detect chantier): opt-in automatic restart for agent sessions that crash unexpectedly. Introduces RestartPolicy per-session configuration with exponential backoff and rolling-window crash-loop cap. Event-driven scheduling evaluates policy on session:exited; periodic sweep executes due restarts via in-place resume. Persists state so daemon restart mid-backoff preserves schedule. Includes comprehensive test suite and proper lifecycle integration.
- ddf0788: Support pinned `@route` suffixes in model references: enhance `currentRouteOf()` to prioritize the model ref's own explicit route over a stale `route.gateway` field, ensuring correct eligibility checks and profile selection when the same model is reachable via multiple billing endpoints.
- ec33fd9: Webview sessions list now uses the tree's fine-grained `activityFor` classifier to distinguish working/idle/stalled sessions and provide more granular filtering options, eliminating disagreement between views.
- 29042ca: Generate OpenCode model menu from shared provider catalog; add model-derived API key auth support and router-prefixed model ID handling across runtime and VS Code configuration UI.
- cce3546: ## Progressive Sessions Webview Loading

  Introduces a new `GET /sessions/summaries` endpoint on the runtime that returns lightweight `SessionSummary` projections with pagination support. The VS Code Sessions webview now uses this endpoint to load the first page (50 summaries) instantly, then offers a "Load more" affordance for older sessions, improving first-paint performance when the daemon holds hundreds of sessions.

  ### Runtime (@agentproto/runtime)
  - Added `SessionSummary` interface — a lightweight projection of `SessionDescriptor` excluding large resume/transcript/policy context
  - Added `listSummaries()` method to `SessionsRegistry` with `limit`/`offset` pagination
  - Added `GET /sessions/summaries` HTTP endpoint

  ### VS Code Extension (agentproto-vscode)
  - Refactored Sessions webview to consume `SessionSummary` instead of full `SessionDescriptor`
  - Implemented progressive loading: bounded first page + "Load more" button
  - Pending optimistic rows merged from store on each render for instant spawn feedback
  - Intelligent refresh: re-fetches the currently loaded slice on SessionStore changes
  - Removed workspace dropdown filter (simplification for paginated model)

  ### Sandbox Box (@agentproto/sandbox-box)
  - Fixed flaky test: strip ANSI color codes from stdout when `FORCE_COLOR=1` is set

- 04aedad: Weekly dependency bump with semver-safe minor/patch updates across 18 packages. Includes Mastra ecosystem update (1.31-1.48.x → 1.52.1), Claude SDK patch (0.3.200 → 0.3.220), build tool updates (turbo, tsx), and general dependency maintenance (yaml, ws, react, etc.). All changes verified to pass build, test, and type checks.
- 837d4ee: Auth Settings webview now distinguishes the curated model count from the total catalog-available count and the runnable count, and surfaces data-supported reasons (e.g. "curated out") when models are unavailable. Native `xai` and `xai-anthropic` profiles remain scoped to their own routes and do not cross-qualify.
- Updated dependencies [c736c02]
- Updated dependencies [d94680f]
- Updated dependencies [bb63cf2]
- Updated dependencies [15e15db]
- Updated dependencies [9bb814f]
- Updated dependencies [96b22d5]
- Updated dependencies [6a0a60c]
- Updated dependencies [636a01b]
- Updated dependencies [e9900a2]
- Updated dependencies [013e7b3]
- Updated dependencies [2ec1af8]
- Updated dependencies [bd79483]
- Updated dependencies [8367648]
- Updated dependencies [93e6309]
- Updated dependencies [0a165ee]
- Updated dependencies [e433dde]
- Updated dependencies [70ee0db]
- Updated dependencies [d10ed02]
- Updated dependencies [831d4f5]
- Updated dependencies [b04dba5]
- Updated dependencies [d90fdc0]
- Updated dependencies [6ff42b4]
- Updated dependencies [7e78a37]
- Updated dependencies [a3deef9]
- Updated dependencies [61b23e0]
- Updated dependencies [3948ef9]
- Updated dependencies [10f9091]
- Updated dependencies [4566930]
- Updated dependencies [75c9c90]
- Updated dependencies [443507d]
- Updated dependencies [fea103e]
- Updated dependencies [fa2e0c9]
- Updated dependencies [b55c58d]
- Updated dependencies [190a6ed]
- Updated dependencies [e44385b]
- Updated dependencies [93e21ea]
- Updated dependencies [589dc04]
- Updated dependencies [d3f6f85]
- Updated dependencies [f669026]
- Updated dependencies [64db0fb]
- Updated dependencies [2efea7d]
- Updated dependencies [8a76cc9]
- Updated dependencies [8f5e5cd]
- Updated dependencies [645279d]
- Updated dependencies [6c1948d]
- Updated dependencies [7b0d7e7]
- Updated dependencies [5ba2032]
- Updated dependencies [ca4b091]
- Updated dependencies [23c5d28]
- Updated dependencies [0515531]
- Updated dependencies [4dbd028]
- Updated dependencies [c506d87]
- Updated dependencies [dfe8023]
- Updated dependencies [3c0ef25]
- Updated dependencies [7f28982]
- Updated dependencies [3f3333a]
- Updated dependencies [230f378]
- Updated dependencies [392021a]
- Updated dependencies [bd24703]
- Updated dependencies [173cff1]
- Updated dependencies [17b503a]
- Updated dependencies [1470be9]
- Updated dependencies [6ff5175]
- Updated dependencies [9d56fa2]
- Updated dependencies [9b1736d]
- Updated dependencies [47dae30]
- Updated dependencies [7465b6c]
- Updated dependencies [05f85ac]
- Updated dependencies [8d20b7e]
- Updated dependencies [242df33]
- Updated dependencies [3865de6]
- Updated dependencies [4d200a9]
- Updated dependencies [14d29fe]
- Updated dependencies [2ef3bd1]
- Updated dependencies [f3f5e82]
- Updated dependencies [70bfab0]
- Updated dependencies [f3f5e82]
- Updated dependencies [5becedc]
- Updated dependencies [babc42d]
- Updated dependencies [23fa73e]
- Updated dependencies [ff9c348]
- Updated dependencies [655b4b6]
- Updated dependencies [281eb5f]
- Updated dependencies [a88a78b]
- Updated dependencies [1cbb910]
- Updated dependencies [358af0e]
- Updated dependencies [7e47007]
- Updated dependencies [2627fe1]
- Updated dependencies [f1484a4]
- Updated dependencies [0f10338]
- Updated dependencies [924cbf6]
- Updated dependencies [04f495f]
- Updated dependencies [91741b3]
- Updated dependencies [4e8640f]
- Updated dependencies [469bc47]
- Updated dependencies [9de8157]
- Updated dependencies [f3b54ad]
- Updated dependencies [e81ad25]
- Updated dependencies [511ce04]
- Updated dependencies [15abbee]
- Updated dependencies [40d6a42]
- Updated dependencies [ec5f64f]
- Updated dependencies [33221ac]
- Updated dependencies [3088e23]
- Updated dependencies [b373165]
- Updated dependencies [42f1217]
- Updated dependencies [d9b4721]
- Updated dependencies [2f246ba]
- Updated dependencies [f1b9828]
- Updated dependencies [4bdea9f]
- Updated dependencies [29042ca]
- Updated dependencies [cce3546]
- Updated dependencies [04aedad]
- Updated dependencies [bcbb6f0]
- Updated dependencies [77e93e5]
- Updated dependencies [68ef7fb]
- Updated dependencies [329ef7a]
- Updated dependencies [4832ced]
- Updated dependencies [b3e1648]
- Updated dependencies [bd79483]
- Updated dependencies [3123238]
  - @agentproto/runtime@2.0.0

## 0.2.0

### Minor Changes

- d14fc55: Add per-window workspace pinning feature to prevent the daemon's global `active` workspace from being mutated across VS Code windows. Includes new `agentproto.selectWorkspace` command, status bar indicator, and spawn wizard integration.
- ed0c269: Add terminal input endpoint and UI toggle for conversation/terminal view switching.
  - HTTP endpoint `POST /sessions/:id/terminal/input` for writing raw input to PTY sessions (FIX 2)
  - DaemonClient method `writeTerminalInput` for terminal input requests
  - VSCode UI: Conversation⇄Terminal segmented toggle for sessions with both representations
  - Routing: Terminal sessions now use `writeTerminalInput` instead of `prompt` endpoint
  - View toggle logic for agent-cli and native-conversation PTY sessions

- 4632ec7: Session management feature set: terminal input routing via POST /sessions/:id/terminal/input, session renaming via PATCH /sessions/:id and session_rename MCP tool, explicit --title flag for spawn, and structured↔terminal view toggle for dual-representation sessions. Includes code-point-aware name truncation, field-independent rename operations, and comprehensive test coverage.
- acd978d: Cut the VS Code extension stable Marketplace release to catch up with the features accumulated on `main` since v0.1.2: mid-session model switch from the conversation panel, capability-resolved session-config picker, workspace-grouped sessions panel with a create-workspace CTA, continuous restart-history transcript with resumed-from dedupe, archivable terminal sessions, and workspace-registry mutation over HTTP.

  The pre-release channel (`vscode-release.yml`, per push) already shipped these; the extension is `private` and excluded from the reviewer's auto-changeset on purpose, so the stable channel is cut deliberately rather than on every push. This is that deliberate cut.

## 0.1.2

### Patch Changes

- d29d7fb: Re-resolve daemon bearer on stale-token 401 and fix token resolution order

## 0.1.1

### Minor Changes

- bbc5070: Composer: stop button, and prompt history on ↑/↓
- 702cb00: Composer: drag-and-drop, `@file` mentions, and attachment chips
- 67dda1f: Composer: paste an image straight into the transcript
- 9cf0cd8: Collapse the transcript header to one line
- 90bc763: Render a step as a row rather than a box
- dee0923: Let the stop confirmation be dismissed for good
- 41e46b7: The transcript tab wears the read-receipt too

### Patch Changes

- 6a8b548: Fix Stop painted as crash; replace lifecycle with activity axis in tree icons and status bar
- 6fda931: Fix sidebar: auto-refresh on clock, unread dot read-receipt, optimistic spawn row
- 5a7ed25: Fix a reaped-after-finishing subagent reading as stopped rather than complete
- 9cec8c5: Fix picking claude-sdk's kimi-k2.7-code spawning against real Anthropic
- bf23320: Fix emphasis failing to span a code span in the transcript renderer
- 8f8d048: Fix VSIX packaging and auto-publish to the Marketplace

## 0.1.0

### Minor Changes

- af7ab1f: Fix transcript-writer seq collision after daemon restart; add structured VS Code conversation rendering
- eaa33b5: Add sessions tree filters/search/grouping, workspace autodetect on spawn, and session restart via MCP
- f913b43: Add agentproto.openTerminal — real Pseudoterminal mirror for PTY and agent-cli sessions

### Patch Changes

- c430b9f: Harden SSE reconnect sleep cancellation, poll-loop disposal guards, and webview hydration
- 4fce66e: Add pack registry, tool-header wildcard filtering, and vscode VSIX packaging script
