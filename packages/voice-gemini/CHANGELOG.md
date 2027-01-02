# @agentproto/voice-gemini

## 0.2.3

### Patch Changes

- 9ef9da3: Require an auth token when starting the daemon on a non-loopback bind address, and raise the minimum `ws` dependency to `^8.23.4`. Box and Daytona sandboxes created by an earlier version have no daemon token, so reconnecting to them is now refused: recreate them (nothing is deleted automatically).
- Updated dependencies [8f1f1ec]
- Updated dependencies [15c3bd6]
- Updated dependencies [7d5eddd]
- Updated dependencies [4ad456e]
- Updated dependencies [37c791d]
- Updated dependencies [79a81b3]
  - @agentproto/voice@1.0.0

## 0.2.2

### Patch Changes

- @agentproto/voice@0.5.2

## 0.2.1

### Patch Changes

- @agentproto/voice@0.5.1

## 0.2.0

### Minor Changes

- 5ab83d4: Declare the Gemini Live duplex descriptor and add injectContext

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
- Updated dependencies [9161c34]
- Updated dependencies [a65ca67]
- Updated dependencies [d0eae9b]
- Updated dependencies [1f69a99]
  - @agentproto/voice@0.5.0

## 0.1.4

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
- Updated dependencies [ec72854]
- Updated dependencies [d5f83d2]
  - @agentproto/voice@0.4.0

## 0.1.3

### Patch Changes

- Updated dependencies [204413d]
- Updated dependencies [87f3a20]
- Updated dependencies [6e462b7]
- Updated dependencies [2dfa454]
  - @agentproto/voice@0.3.0

## 0.1.2

### Patch Changes

- Updated dependencies [bc39e63]
- Updated dependencies [83b3c87]
- Updated dependencies [0364992]
- Updated dependencies [fa96d71]
- Updated dependencies [797624c]
- Updated dependencies [615cb30]
- Updated dependencies [1601a5a]
- Updated dependencies [f670111]
  - @agentproto/voice@0.2.0

## 0.1.1

### Patch Changes

- 8e61d2f: Weekly dependency refresh (minor-patch).

## 0.1.0

### Minor Changes

- fdb4d55: Add `@agentproto/voice-gemini`, a Gemini Live (BidiGenerateContent) realtime provider for `@agentproto/voice`: one WebSocket per session, a single setup frame (bidi model, AUDIO responses, voice, both transcriptions, JSON-Schema tool declarations), base64 PCM16 input with `activityEnd` commits, tool-call round trips, interrupted-turn handling and usage mapping. `refreshTools()` reconnects with a fresh setup because the Live wire freezes tools at setup.

  Update the `gemini` provider defaults comment in `@agentproto/voice` to record that the model catalog's `google/gemini-live` entry now carries the same bidi Live model id.

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- Updated dependencies [1bd0a31]
- Updated dependencies [fdb4d55]
- Updated dependencies [5b792bc]
- Updated dependencies [81b8e59]
- Updated dependencies [23a5c2c]
  - @agentproto/voice@0.1.0
