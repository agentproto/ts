# @agentproto/git-cas

## 0.1.2

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.1.1

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.1.0

### Minor Changes

- 7f3909d: New package `@agentproto/git-cas`: a compare-and-swap `git push` that updates `refs/heads/<branch>` only while the remote still equals the expected SHA (or is absent), using `--force-with-lease=<ref>:<sha>` behind an ancestry precheck. Returns a typed outcome (`pushed`, `noop`, `head_moved`, `rejected_other` with a reason), prints one redacted `git_cas_push` JSON log line, never retries or rebases. Ships pure `buildCasPushArgv` / `buildCasPushCommand` / `classifyPush` helpers and an `agentproto-git-cas push` CLI (exit 0 pushed/noop, 3 head_moved, 4 rejected_other).
