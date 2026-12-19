# Langfuse session trace labels

When an opted-in session opens its Langfuse trace (`recordPrompt`), `setSessionMetadata` labels `trace-create` with `metadata` (`origin`, `harness`, `model`, `profileRef`, `parentSessionId` — absent keys omitted) and `tags` (`origin:<origin>` and `harness:<harness>`); `origin` is a naming convention read from the descriptor (`ci:` / `sandbox:` / `sandbox*` fields, otherwise `local`), not a new persisted descriptor field, and the transport is unchanged.

`model` also seeds each turn's `generation-create`: Langfuse prices a generation per model, so a generation created without one is costed at 0 even when the project defines prices for the model the session actually ran. The field is omitted when the descriptor carries no model (or an empty one), and a usage snapshot that reports its own model still takes precedence — `recordUsageSnapshot` writes it on the later `generation-update`.
