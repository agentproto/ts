# @agentproto/reach-chat-sdk

## 0.1.8

### Patch Changes

- Updated dependencies [8aef758]
  - @agentproto/reach@0.6.1

## 0.1.7

### Patch Changes

- Updated dependencies [e27cbea]
- Updated dependencies [e27cbea]
- Updated dependencies [d5e2b6b]
  - @agentproto/reach@0.6.0

## 0.1.6

### Patch Changes

- Updated dependencies [46e13c1]
  - @agentproto/reach@0.5.0

## 0.1.5

### Patch Changes

- Updated dependencies [c15c118]
  - @agentproto/reach@0.4.0

## 0.1.4

### Patch Changes

- Updated dependencies [282c2f0]
  - @agentproto/reach@0.3.1

## 0.1.3

### Patch Changes

- Updated dependencies [2ae5636]
  - @agentproto/reach@0.3.0

## 0.1.2

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/reach@0.2.1

## 0.1.1

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [b1a0a76]
- Updated dependencies [31c4639]
- Updated dependencies [7de42f8]
- Updated dependencies [5810205]
- Updated dependencies [d4fc593]
  - @agentproto/reach@0.2.0

## 0.1.0

### Minor Changes

- 8e5c9a8: New REACH adapter kind `chat-sdk`, in the new optional package `@agentproto/reach-chat-sdk` (Chat SDK `chat`, `@chat-adapter/whatsapp` and `@chat-adapter/state-memory`, all pinned to 4.44.0). First platform: WhatsApp Cloud API, `tell` only, outbound only. A route entry `{ id, kind: "chat-sdk", platform: "whatsapp", to, whatsapp: { phoneNumberId, accessToken }, timeoutMs? }` posts one text (the summary, then each link on its own line, capped at 4096 characters) and answers `delivered`, `deduped`, `undelivered(outside-24h-window)` on Meta error 131047, `failed(maybe-sent)` once the post started, `failed(send-failed)` before it, or `failed(timeout)` (default 10 s). An `ask` answers `undelivered(ask-not-supported)` with no request, so the route goes on to the floor. No token, phone number id, recipient or Meta error text is put in a receipt or a log line.

  `@agentproto/reach` adds `ReachChatSdkRouteEntry` to the `ReachRouteEntry` union. `@agentproto/runtime` accepts the entry in `reach.routes.*`, redacts `whatsapp.accessToken` to `{ set: true }` in `config_get`, lists the package under `optionalDependencies` and imports it only when the owner route names a `chat-sdk` entry (otherwise such an entry is skipped `chat-sdk-not-installed`). A route made only of `chat-sdk` entries cannot acknowledge an approval, so it starts no router and the Telegram bridge keeps announcing on its own.

### Patch Changes

- Updated dependencies [d1b04e3]
- Updated dependencies [8e5c9a8]
- Updated dependencies [af8e0db]
  - @agentproto/reach@0.1.0
