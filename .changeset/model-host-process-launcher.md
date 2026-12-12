---
"@agentproto/model-host": minor
---

Add `@agentproto/model-host/launcher` (Node only): `ProcessLauncher`, a concrete `Launcher` for the `local` driver that runs an installed llama-server (gguf) or MLX server as a supervised child process, with bounded exponential-backoff restart, a journal file and group-wide stop.
