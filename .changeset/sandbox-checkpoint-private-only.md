---
"@agentproto/runtime": patch
---

The sandbox checkpoint no longer pushes uncommitted work to a public repository. The new `defaults.sandbox.checkpoint.push` setting (`private-only` by default, `always`, `never`) decides it: with `private-only`, the snapshot is pushed to `agentproto-checkpoint/<branch>` only when the host API reports the repository as not public, and when visibility is unknown nothing is pushed and the snapshot is kept as a bundle on the host. The teardown provenance stamp also no longer adds an empty commit to a branch the remote already has, so closing a session on a PR branch does not re-run CI.
