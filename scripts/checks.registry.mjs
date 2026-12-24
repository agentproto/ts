/**
 * Declarative registry of the repo gates that `scripts/checks.mjs` runs.
 *
 * Each entry is one command, run from the repository root without a shell
 * (argv as written here). Entries run in the order listed, one group at a
 * time, and the first non-zero exit stops the group with that exit code: the
 * same behaviour as the separate workflow steps (and multi-line `run:` blocks
 * under `bash -e`) these entries replace.
 *
 * `step` is the workflow step name the entry used to have, kept so a failure
 * still names the gate a reader knows.
 *
 * Groups:
 *   pr       repo gates of ci.yml's `typecheck` job. The `canonical` entries
 *            read the pinned canonical specs checkout in `.canonical-specs`,
 *            which the job checks out before calling the runner.
 *   release  gates on the built `dist/` before anything is published: run
 *            by ci.yml after the build and by release.yml before publish.
 */

/** @typedef {{ id: string, group: string, step: string, cmd: string[] }} Check */

/** @type {Check[]} */
export const CHECKS = [
  // ---- release: on the built dist/, last before publish ----
  // A published file (a source map's embedded `sourcesContent` included) must
  // not carry an absolute local path or a user name.
  { id: 'published-paths', group: 'release', step: 'Check published files for local absolute paths', cmd: ['node', 'scripts/check-published-paths.mjs'] },
  // A published package may only import (JS or .d.ts) @agentproto/* packages
  // npm installs next to it: a private one must be bundled.
  { id: 'bundle-externals', group: 'release', step: 'Check bundle externals', cmd: ['node', 'scripts/check-bundle-externals.mjs'] },

  // ---- pr: repo gates of ci.yml's typecheck job ----
  // The root `pretest` hook runs this before `pnpm test`; the CI test shards
  // call turbo directly and skip that lifecycle hook, so it runs here.
  { id: 'cli-docs', group: 'pr', step: 'Check CLI docs coverage (pretest)', cmd: ['node', 'scripts/agentflow/docs.mjs', '--check'] },
  // install.sh end to end against fake npm/node/agentproto shims in a sandbox
  // HOME (npm-prefix fallback when the global prefix is root-owned). No real
  // npm, no network, no sudo.
  { id: 'bootstrap-installer', group: 'pr', step: 'Run bootstrap installer tests', cmd: ['bash', 'scripts/bootstrap/install.test.sh'] },
  // A GENERATED schema.ts must match its vendored JSON Schema draft, or the
  // next `scaffold-aip` regen silently erases a hand edit.
  { id: 'spec-drift', group: 'pr', step: 'Check spec/codegen drift', cmd: ['node', 'scripts/check-spec-drift.mjs'] },
  // Ratchet on packages/runtime/src: flat .ts file count and files over 1500
  // lines only go down (scripts/runtime-freeze-baseline.json).
  { id: 'runtime-freeze', group: 'pr', step: 'Check runtime freeze', cmd: ['node', 'scripts/check-runtime-freeze.mjs'] },
  // Public repository: no private product or repository name in a tracked
  // file or path (exemptions in scripts/private-names.json).
  { id: 'private-names', group: 'pr', step: 'Check private names', cmd: ['node', 'scripts/check-private-names.mjs'] },
  // A public package may not depend on a private one: npm could not install it.
  { id: 'public-deps', group: 'pr', step: 'Check public packages depend only on public ones', cmd: ['node', 'scripts/check-public-deps.mjs'] },
  // No source builds the default home by hand: `agentprotoHome()` decides where the daemon keeps its state. Reads the sources of
  // several packages, so it runs on every PR rather than with the tests of the packages a PR touches.
  { id: 'home-paths-test', group: 'pr', step: 'Check home paths', cmd: ['node', '--test', 'scripts/check-home-paths.test.mjs'] },
  { id: 'home-paths', group: 'pr', step: 'Check home paths', cmd: ['node', 'scripts/check-home-paths.mjs'] },
  // Value-import cycle ratchet of packages/runtime/src against
  // scripts/runtime-cycles-baseline.json.
  { id: 'runtime-cycles', group: 'pr', step: 'Check runtime import cycles', cmd: ['node', 'scripts/check-runtime-cycles.mjs'] },
  // Full vendored-vs-canonical diff of specs/resources/ (see sync-specs.mjs).
  { id: 'vendored-spec-drift', group: 'pr', step: 'Check vendored spec drift', cmd: ['node', 'scripts/sync-specs.mjs', '--check', '--source', '.canonical-specs/specs/resources'] },
  // AIP-70 names ratchet against scripts/names-pending.json. A pinned
  // canonical commit older than AIP-70 prints one skipped line and exits 0.
  { id: 'canonical-names', group: 'pr', step: 'Check canonical names (AIP-70)', cmd: ['node', 'scripts/check-names.mjs', '--names', '.canonical-specs/specs/names.json'] },
  { id: 'docs-paths-test', group: 'pr', step: 'Check docs paths and design headers', cmd: ['node', '--test', 'scripts/check-docs-paths.test.mjs'] },
  { id: 'docs-paths', group: 'pr', step: 'Check docs paths and design headers', cmd: ['node', 'scripts/check-docs-paths.mjs'] },
  // Fails on a dangling `AIP-<N>` reference against the canonical registry
  // (specs/meta.json); warns, without failing, on "no AIP ..." comments.
  { id: 'aip-refs', group: 'pr', step: 'Check AIP references', cmd: ['node', 'scripts/check-aip-refs.mjs', '--source', '.canonical-specs'] },
  // Code references cited in AGENTS.md and the agent recipes must resolve
  // (path exists, `#Symbol` present, no line numbers).
  { id: 'agents-refs-test', group: 'pr', step: 'Check AGENTS.md references', cmd: ['node', '--test', 'scripts/check-agents-refs.test.mjs'] },
  { id: 'agents-refs', group: 'pr', step: 'Check AGENTS.md references', cmd: ['node', 'scripts/check-agents-refs.mjs'] },
  // The workstation template's derived artifacts must match
  // templates/workstation/versions.json. File comparison only.
  { id: 'template-sync', group: 'pr', step: 'Check template sync drift', cmd: ['node', 'scripts/sync-templates.mjs', '--check'] },
  // Push sites have one owner, scripts/agentflow/bot-push.mjs: a raw push in a
  // workflow fails unless that workflow is allowlisted.
  { id: 'bot-push', group: 'pr', step: 'Check for direct push sites', cmd: ['node', 'scripts/check-bot-push.mjs'] },
]
