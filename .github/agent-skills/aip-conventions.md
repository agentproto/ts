# Skill: AIP conventions (@agentproto/ts house rules)

Apply these repo-specific rules to any review, fix, or PR you produce.

## Architecture
- This monorepo implements open agent standards (AIPs) as `@agentproto/*`
  packages. Each spec under `specs/resources/` has a matching package. Keep code and spec
  in sync — a behavior change usually needs both.
- Tools are authored with `defineTool → implementTool → defineDriver` and
  projected to cli/http/mcp/sdk/mastra/ai-sdk. A new verb is new public surface.

## Changesets (changesets/changesets)
- Every PR that touches a published `@agentproto/*` package needs a changeset.
- Bump rules:
  - **patch** — bug fix, internal refactor, test, docs, CI, dep bump.
  - **minor** — new exported function/type/class, new optional parameter, new
    MCP tool verb, any backward-compatible feature.
  - **major** — removed/renamed export, incompatible signature change, breaking
    behavior.
- `scripts/**` and `.github/**` changes with no package export change get **no**
  changeset entry.
- Use `list_changed_packages` to ground the package list; do not guess from a
  truncated diff.

## Type safety
- No `any` in exported signatures. Prefer discriminated unions over boolean
  flags for multi-state inputs.
- The shared tsconfig base is `"strict": true` (`packages/tooling/typescript/base.json`);
  `exactOptionalPropertyTypes` is NOT enabled — do not demand conditional
  spreads (`...(x ? { x } : {})`) on that basis.

## Tests
- New exported behavior needs a test. Bug fixes need a regression test that
  fails before the fix.
- Tests run via Vitest. Keep them deterministic — no real network, no clocks.

## Tool family docs
- Touching a tool's code (schema, description, behavior) means re-reading its
  family doc in `packages/runtime/src/tool-docs/`; flag a doc the change made
  stale (tests only catch schema drift, not behavior drift).
- A new tool ships with its family doc in the same PR: the partition test in
  `packages/runtime/src/__tests__/tool-docs.test.ts` fails for a tool no family
  documents.

## Review tone
- Lead with correctness and type-safety findings; nits last and clearly labeled.
- Approve when the change is correct, typed, tested, and changeset-accurate.
  Request changes only for real defects, not style preferences.
