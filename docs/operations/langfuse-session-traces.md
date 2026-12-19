# Langfuse session trace labels

When an opted-in session opens its Langfuse trace (`recordPrompt`), `setSessionMetadata` labels `trace-create` with `metadata` (`origin`, `harness`, `model`, `profileRef`, `parentSessionId` — absent keys omitted) and `tags` (`origin:<origin>` and `harness:<harness>`); `origin` is a naming convention read from the descriptor (`ci:` / `sandbox:` / `sandbox*` fields, otherwise `local`), not a new persisted descriptor field, and the transport is unchanged.
