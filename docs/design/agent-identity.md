# An agent entity, not a session: durable identity and its definition

**Date:** 2026-12-12
**Status:** Design. No code in this document.
**Scope:** Making the durable unit an **agent** (identity, definition, owned
crons/follows/tasks, grants) and the **session** an ephemeral run of it;
plus the first concrete instance — a resumed session must reload its agent
definition when the definition changed.
**Code base:** `agentproto/ts` `main` @ `8fce9f2a3`.
**Specs:** AIP-42 AGENT (the definition), AIP-41 ROUTINE (schedules),
AIP-20 WORK (tasks), AIP-46 (delegation), AIP-58 (runs).

Paths are relative to `packages/runtime/src/` unless stated otherwise.

---

## 1. Problem

Everything is indexed on the session, which is ephemeral. An agent — a
supervisor, a PM, an orchestrator — loses its identity when its session dies
or is relaunched:

- **orphaned supervisors** — a child's `message_parent` resolves the recorded
  parent id; the parent may be dead and replaced;
- **crons pin a session id** and break when the id changes (partly mitigated
  today by an agent-label target — see §2);
- **follows point at a dead session** — the follower id is the wake target;
- **task boards are keyed on a session root** (`tree:<rootSessionId>`);
- **a new session cannot pick up an agent's work** without the old
  transcript;
- **a definition change does not reach a resumed session**, because the
  AIP-42 manifest is rendered once at spawn.

The task asks for an entity "agent" (identity, memory, crons, follows,
tools, rights) to which sessions attach — and a concrete fix for the
definition-reload half.

## 2. What already exists (cite before inventing)

| Piece | Where | What it already gives |
|---|---|---|
| AIP-42 manifest | `packages/agent/src/load-agent.ts`, `runtime/src/spawn-agent-manifest.ts` | The durable **definition**: role text, tools, delegates, policy. Loaded at spawn via `agentId` / `agentPath`. |
| Spawn defaults | `agent-start-schema.ts:388` `agentId`, `:393` `agentPath` | A spawn can name the agent it is an instance of. |
| Typed identity on the row | `session-descriptor.ts:1233` `parentSessionId`, `:1386` `continuedFrom`, `:1394` `continuedTo`, `:1402` `succeeds`, `:1409` `succeededBy` | Lineage, continuation and declared succession are first-class. |
| Label | `session-descriptor.ts:671` `operatorLabel` | A durable, operator-assigned name; carried across restart / continue-fresh; `session_rename` never touches it. |
| Label-addressed cron | `cron-scheduler.ts:118-121`, `:172` `agent:<label>`, `:839` resolution at fire time | A `prompt-session` job survives a relaunch **if** it targets a label. `:498` re-points jobs on continue-fresh. |
| Successor resolution | `session-retirement.ts:68` `resolveSuccessor`, `lineage-handover.ts:139` `handoverLineage`, `lineage-tools.ts` `session_adopt` | A dead session's work can be routed to its successor; children can be re-parented. |
| Role hot refresh | `agent-role-refresh.ts` (`fingerprintAgentRole`, `computeAgentRoleRefresh`, `renderRoleUpdateNotice`), `sessions.ts:11027` `refreshAgentRole` | Detects an AGENT.md edit and steers the live session; flags a tools change as restart-only. |
| Role watch | `sessions.ts` `setAgentRoleWatch`, tool `session_role_watch` | Event-driven refresh on file change (in-memory; dropped on daemon restart). |
| Follows survive a dead follower | `session-follow-store.ts:12` | A follow row is kept when the follower is gone; the follower "may be revived". |
| Opaque meta | `session-descriptor.ts:1471` `meta?: Record<string, string>` | The manifest identity is stored as strings (`meta.agentId`, `meta.agentManifestPath`, `meta.boardId`, `meta.agentRoleHash`) — a convention, not a typed ref. |
| Task board | `task-ledger.ts:42` | Default board is `tree:<rootSessionId>` (lineage walk), or the spawn-stamped `meta.boardId`. |
| Delegation/grants | `permissions.ts`, `session-owner.ts`, AIP-46 design in `docs/design/permissions.md` | Grants key on the session principal today; label grants match root sessions only. |

**Bottom line:** the pieces of a durable identity exist (label, lineage,
successor, manifest, hot refresh) but they are **not one entity**. There is
no `agents.json` registry and no typed `AgentRef`; a cron/follow/task
references a session id or a mutable label, and the manifest definition is
session-scoped (`meta.agentRoleHash` lives on the session, not on the
agent).

## 3. Options

### A. Full agent registry (`~/.agentproto/agents.json`)
An `AgentRecord` per logical agent: stable `agentId`, manifest path,
defaults (model, profile, posture), tags/labels, owned artifacts (crons,
follows, routines, task board, memory), and a `sessionIds[]` history.
Sessions carry a typed `agentRef`; crons/follows/tasks/sentinels reference
`agent:<id>` and resolve to the live session at fire time.

Pro: one place for identity, ownership and inheritance; grants and memory
can key on it; a new session resumes the agent's work. Con: a new store and
a migration; must not become a second source of truth beside the manifest
and the registry.

### B. Make `operatorLabel` the durable key (no new store)
Pro: already survives restart/continue-fresh; `agent:<label>` cron targeting
already exists; `findLiveLabelHolder` / `exclusiveLabel` / `succeeds`
already arbitrate a hand-over. Con: a label is operator-scoped (root
sessions only for grants), mutable, and not unique unless `exclusiveLabel`
is used; it names a session lineage, not an agent with owned artifacts.

### C. New AIP "AGENT INSTANCE" resource
Pro: declarative. Con: AIP-42 already declares the agent; a second spec for
the instance must not duplicate it, and the runtime store is the urgent
part. Better to land the runtime entity, then propose the spec (§7).

### D. Do nothing, keep session ids
Pro: zero work. Con: exactly the orphaned/relaunched failures the task
lists.

## 4. Recommendation — B now, A as the target

Stage it so each step is useful on its own and none breaks the current
label-based flows.

### Phase 1 — typed ref + resolution (small)

1. **`AgentRef` on the descriptor.** Add `agentId?: string` (typed, resolved
   from the manifest or the label) next to the existing `meta` strings, and
   a `resolveAgentRef(desc)` helper that prefers `meta.agentId`, then the
   manifest path's id, then `operatorLabel`. No behaviour change yet.
2. **Resolve to the live session at use time.** Generalize the cron label
   resolver (`cron-scheduler.ts:839` `sessionsWithLabel`) into one
   `resolveAgentSession(agentRef)` used by crons, follows, sentinels and
   `message_parent`. Always resolve at fire/wake time, never at create time.
3. **Task board by agent.** Let a task's default board be
   `agent:<agentId>` when the spawn carries one, with `tree:<root>` as the
   fallback (same precedence `meta.boardId` already has at
   `task-ledger.ts:710`).

### Phase 2 — the record (medium)

4. **`agents.json`.** A minimal `AgentRecord`: `{ agentId, manifestPath,
   label?, defaults, createdAt, sessionIds[], owned: { cronIds, followIds,
   routineIds, boardId } }`. Written at spawn (upsert by `agentId`), read by
   the resolver. It is an index, not a second definition: the AGENT.md stays
   the source of truth for role/tools/policy.
5. **Spawn by agent.** `agent_start { agentId }` already fills from the
   manifest; make it also pick up the record's defaults when the caller
   leaves them unset (precedence: caller > record > manifest > adapter).
6. **Adoption and succession at agent level.** `session_adopt` and
   `resolveSuccessor` operate on the agent's `sessionIds[]`, so a child
   re-parents onto the agent's new session, not a dead id.

### Phase 3 — rights and memory (larger)

7. **Grants keyed on the agent.** AIP-46 delegation already wants the
   authenticated principal; an agent ref is a stable principal across a
   relaunch. Keep narrowing-only: `effective(child) ⊆ effective(parent)` and
   the agent cannot widen its own grants.
8. **Memory by agent.** Bind the existing memory store (`memory/stores.ts`)
   to the agent ref so a new session recalls the agent's memory without
   copying the transcript.

## 5. The concrete instance — reload the definition on resume (task 20bf3c0f)

This is the first work package of Phase 1 and it is independently valuable.

### 5.1 Problem today

`spawn-agent-manifest.ts` renders the manifest **once** at spawn. A resumed
or continued session keeps the definition it was born with. The hot-refresh
machinery exists but is **explicit**: `refreshAgentRole` runs only when
`session_role_refresh` is called (or a `session_role_watch` fires), and the
watch is in-memory (`sessions.ts:11100-11145`). Nothing calls it on the
resume path. The fingerprint lives on the **session**
(`session-spawn.ts:6671-6672` `meta.agentRoleHash` / `agentToolsHash`;
`sessions.ts:11051-11092` diffs and advances it), so a brand-new continuation
session starts from a carried baseline, not from "what the agent is now".

A host app that composes its own persona prompt outside AGENT.md (sends it
once at spawn, then just resumes in place) has the same problem with no
fingerprint at all.

### 5.2 Recommendation

1. **Move the fingerprint to the agent record.** `{ roleHash, toolsHash,
   source }` belongs on `AgentRecord` (Phase 2), not only on the session
   meta. The session keeps its copy for compatibility, but the baseline a
   new session compares against is the agent's.
2. **Diff on resume.** After a resume / continue-fresh spawns or revives a
   session, call `computeAgentRoleRefresh` with the agent's baseline and the
   freshly rendered definition. This is the same pure module
   (`agent-role-refresh.ts:105`), so no new diff logic.
3. **Deliver the delta.** If the role text changed, prepend
   `renderRoleUpdateNotice(roleText)` (already exported) to the first prompt
   of the resumed session — the same steer text a live refresh sends, so the
   wording cannot drift. Do not overwrite the conversation context.
4. **Tools changed ⇒ restart.** A `toolsHash` change is reported
   (`toolsChanged: true`) and flags "restart required"; stdio MCP servers
   are fixed at spawn. Never silently claim a tools change took effect.
5. **App-host personas.** For a host app that renders a persona outside
   AGENT.md, let it pass a `personaDigest` at spawn (a new optional field on
   `agent_start`, or reuse `operatorDigest`'s pattern) and compare it on
   resume. The daemon does not need to know the prompt; it only needs the
   digest to decide "changed / unchanged" and to ask the host for the new
   text. Keep it non-secret and non-authoritative.

### 5.3 Why this shape

- It reuses the already-tested fingerprint/diff/notice contract; the only
  new behaviour is **when** it runs (resume) and **where the baseline
  lives** (agent, not session).
- It is honest about the tools boundary instead of pretending a hot reload
  can change stdio servers.
- It makes the agent's definition durable independently of any one session,
  which is the point of the parent task.

## 6. Steps

1. `AgentRef` + `resolveAgentRef` on `SessionDescriptor`; backfill from
   `meta.agentId` / manifest path / `operatorLabel`; no behaviour change.
2. One `resolveAgentSession` used by cron, follow, sentinel and
   `message_parent`; resolve at fire/wake time.
3. `AgentRecord` store (`agents.json`, atomic write like `follows.json`);
   upsert on spawn; `agentId` uniqueness enforced.
4. Spawn defaults from the record; precedence documented and tested.
5. Task board `agent:<id>` precedence; keep `tree:` fallback.
6. Resume hook: `computeAgentRoleRefresh` + `renderRoleUpdateNotice` on
   resume/continue-fresh; persist the new baseline on the agent record.
7. `personaDigest` (or reuse `operatorDigest`) for host-rendered personas.
8. Grants and memory on the agent ref (Phase 3), narrowing-only.
9. AIP write-up: an agent **instance** resource that points at an AIP-42
   definition (Phase 3, after the runtime shape is proven).

## 7. Tests

Identity/resolution:

- A session spawned with `agentId` gets `agentRef`; a restart and a
  continue-fresh both resolve to the same agent, with a new session id.
- A cron with `agent:<label>` fires after the session id changes; a cron
  pinned to the old id with no label does not (the documented limitation).
- A follow survives its follower's death and wakes the agent's successor.
- A task created on `agent:<id>` is still listed after the session dies and
  is re-spawned.

Ownership/grants:

- A child spawned by the agent cannot widen the agent's grants
  (`effective(child) ⊆ effective(parent)`); a relaunch does not reset a
  narrowed grant.
- `exclusiveLabel` refuses a second live holder; a declared `succeeds`
  hand-over moves the label and the resolver follows it.
- An `agentId` collision refuses the spawn/record rather than silently
  merging two agents.

Definition reload:

- Resume with an unchanged manifest: no notice, baseline unchanged.
- Resume after a role edit: exactly one `renderRoleUpdateNotice` is
  prepended, the new baseline is stored on the agent record, and the
  conversation context is preserved.
- Resume after a tools edit: no silent success; `toolsChanged` / restart
  flag is reported.
- A host persona digest that changed triggers a re-render request; one that
  did not, produces no prompt noise.
- A session spawned before the baseline existed establishes one and reports
  no change (do not guess a diff).

## 8. Open questions

- Is `agentId` the manifest id, the operator label, or a new id? (Lean: a
  new stable id on the record, with the manifest id and label as
  attributes; a manifest can back several agents.)
- Does the record own crons, or does a cron name the agent? (Lean: the cron
  names `agent:<id>`; the record indexes it for "what does this agent own"
  but is not the authority — the cron file stays authoritative.)
- Is there one workspace per agent? (Lean: no — an agent can act in several
  workspaces; the workspace is a property of the session/run, not the
  identity.)
- Do we need an AIP, or is the runtime record enough? (Lean: runtime first;
  propose the instance resource only once Phase 2 is stable, and never
  duplicate the AIP-42 definition.)
