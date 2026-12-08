# `@agentproto/conversation` — contract

Status: draft, version 1. This file is the interface of the conversation
package and it is design-first: `@agentproto/conversation` is not published
yet (the directory holds a private placeholder until the core lands in a
following change, as `packages/jury` did). The core, the daemon seat host and
every consumer will cite this file; a change to a field, a status or a rule
starts here.

Governing spec: none of its own. There is no new AIP and nothing changes in
AIP-48. One spec moves later: AIP-24 (Assembly), peers mode, which knows only
"every member once per round". A speaking order and stop rules for it will join
the amendment already planned for the jury, once two consumers run on this
code.

A **conversation** is a bounded exchange between a small number of
**participants** (agents behind a model and an access profile). Two ways of
ordering speech live in the same package:

- `rounds`: **simultaneous** rounds. Everyone answers at the same time, each
  sees the previous round. This is the scheduler the jury uses; it **moves**
  here from `@agentproto/jury`.
- `turns`: **speaking turns**. Participants speak one after the other on one
  shared thread. New.

Both write to the same journal and resume the same way.

The package is pure: it reads no file, opens no socket, starts no process and
no session. Each participant is an injected port (`ParticipantPort`); the host
decides what answers.

## 1. Where it lives, and why

`packages/conversation`, a new package, pure like `@agentproto/jury`: its only
runtime dependency is `zod` (declared with the core, together with `src` and the build; the
placeholder `package.json` carries none yet). No command launching, no filesystem access (the
journal is a port; a file-backed journal belongs to the host).

| Place considered | Verdict | Reason |
|---|---|---|
| `@agentproto/jury`, next to `rounds` | No | The jury is the scoring tool; it must not become the home of something else |
| `@agentproto/agent-runtime` (AIP-48 kernel) | No | Its contracts are the right ones (`Turn`, substrate), but the package carries command launching (`@agentproto/cli-exec`) and manifest file reading, so the pure jury could not depend on it. Its loop (`runtime.ts`: "one cycle = read substrate → dispatch → execute → append") is a single cycle driven from outside, with no stop rule and no resume |
| `@agentproto/conversation` | Yes | Pure, two schedulers in one place, two users from day one (jury, seats) |
| In an application | No | The same loop would be rewritten in the next application |

`@agentproto/jury` will depend on `@agentproto/conversation`. The dependency
never goes the other way.

## 2. Vocabulary

| Word | Meaning |
|---|---|
| `participant` | One speaker (a model behind an access profile, or a test double) |
| `reply` | The text a participant produces when it is its turn |
| `thread` | The ordered replies already entered into the journal |
| `turn` | One entry of the journal (`JournalTurn`); also, in `turns`, one reply's slot in the speaking order |
| `proposal` | A reply produced but not yet entered into the thread (step-by-step mode only, section 7) |
| `seat` | A participant as the daemon hosts it (section 8) |
| `stop reason` | Why a conversation ended |

Do not use `juror`, `ballot`, `verdict` or `lane` for conversation objects:
those belong to the jury, the review spec and the decision spec. The
participants of a jury are still called jurors in the jury's own documents.

## 3. What moves from `@agentproto/jury`

Moves to `@agentproto/conversation`, **unchanged** (name, signature, behaviour):

| Object | Today in `@agentproto/jury` |
|---|---|
| `runRounds` and its types (`RoundsInput`, `RoundsResult`, `RoundContext`, `RoundOutput`, `RoundDrop`, `RoundRecord`), `ROUND_END` | `rounds.ts` |
| `JournalPort`, `JournalTurn`, `JournalTurnInput`, `createMemoryJournal` | `types.ts`, `journal.ts` |
| `EXPOSURES` / `Exposure`, `DROP_CLASSES` / `DropClass` (the outcome classes of section 6) | `types.ts` |

`@agentproto/jury` **re-exports every one of them under the same name**, so no
import in the jury, in the daemon or in an application changes. The jury's
tests (`jury.test.ts`, `rounds.test.ts`, 29 tests at the time of writing)
**pass as they are**, with no edit, once `rounds` has moved: that is an
acceptance criterion of step 1, not a goal.

The moved `rounds` test file may be copied into the new package; the original
stays in the jury's suite until the re-export is proven by it.

## 4. The journal: one shape, one port

There is one journal. `rounds` and `turns` write to the same `JournalPort`
(`append` / `read(since?)`, with `kind` and optional `location`), the same
`JournalTurn` (`id`, `participantId`, `content`, `timestamp`, `meta`), the same
shape as the AIP-48 conversation substrate. The daemon's file journal
(`createFileJournal`: one JSON line per turn, a torn last line dropped on
read) serves both schedulers and is the one file implementation. Reading and
resuming are identical for both.

`meta.kind` says what a journal turn is. A reader that does not know a kind
ignores it.

| `meta.kind` | Written by | Content |
|---|---|---|
| `open` | `turns` | First turn of a `turns` run: fingerprint of participants, order, subject, `allowExposure` and opening text, protocol version. The stop rules are left out of it on purpose: a resume may raise them (section 10). `content` is empty |
| `reply` | `turns` | A reply entered into the thread. `participantId` is the speaker. `meta`: `seq` (1-based position in the thread), `cost`, `sessionId`, `transcriptPath`, `source` (`"participant"` or `"caller"`, section 7), `edited: true` when the caller replaced it |
| `revision-failed` | `turns` | A `revise` whose rewrite failed; the original stays pending. `meta`: `seq`, `class`, `message`, `cost`. Counted against the per-turn revision bound on resume |
| `retracted` | `turns` | A proposal or a replaced reply that did not enter the thread: kept for audit, **never shown to any participant** and never counted in the thread. `meta`: `seq`, `reason` (`replaced`, `withdrawn` or `revised`), `cost`, and `instruction` for `revised` |
| `drop` | `turns` | A participant left: `meta.class`, `meta.seq` (the turn it failed at), `meta.message?` |
| `hold` / `release` | `turns` | The caller took over a participant, or gave it back (section 7) |
| `stop` | `turns` | Last turn of a finished run: `meta.stopReason` |
| `round-end` | `rounds` | End marker of a complete round (existing, unchanged) |

Rules:

- `rounds` writes a round only when it is complete (existing rule, unchanged).
- `turns` writes a reply **as soon as it is accepted**; a reply is its own
  complete unit. A proposal that was not accepted is written only as
  `retracted`.
- A journal started by one scheduler is refused by the other
  (`journal-mismatch`): the first turn tells which one. A journal made for a
  different set of participants, a different order or a different subject is
  refused the same way.

## 5. `turns`: the speaking-turn scheduler

### 5.1 `ConversationRequest`

| Field | Content |
|---|---|
| `participants` | At least two. Each: `{ id, label?, instructions, context, files?, harness?, model?, profile?, spawnPreset?, effort?, family?, exposure? }`. `instructions` is who the participant is and how it speaks; `context` is the only knowledge it is given, in text. `files` is an optional list of `{ path, text }` (a relative path without `..`) the host places in the participant's working directory (section 8); a participant has no other file. `harness`, `model`, `effort` and `family` are free strings the core only passes on. `profile` is an opaque string: the core never reads it, the host passes it at launch. `spawnPreset` names an existing single-launch preset (`profile` and `spawnPreset` exclude each other). `exposure` is `"local"`, `"first-party"` or `"third-party"` (default `"third-party"`, the most restrictive). A request never carries a key or a secret |
| `order` | `"alternate"`, a list of participant ids, or `"floor"` (section 5.2). Default `"alternate"` |
| `stop` | `{ maxTurns, endMarker?, maxSpendUsd?, turnTimeoutMs, totalTimeoutMs }` (section 5.3). `maxTurns`, `turnTimeoutMs` and `totalTimeoutMs` are required: a conversation always ends |
| `subject` | `{ title?, context?, sensitivity: "public" \| "private" }`. `title` and `context` are shown to every participant; `sensitivity` drives section 9 |
| `allowExposure` | Exposure levels a `private` subject may be sent to. Default `["local"]` |
| `opening` | Optional text sent to the first speaker as the start of the thread (the question, the case, the first line). Without it the first speaker starts from `subject` alone |
| `partial` | Default `false`. Whether a conversation may start when section 9 refuses some participants (section 9) |
| `minParticipants` | Fewest active participants for the conversation to go on. Default `2` |
| `batchId` | Optional label grouping several conversations run together (host-side spending cap) |

Ids are unique, and a participant `id` is 1 to 64 characters of letters, digits, `_`, `.` and `-`, not starting with `.` or `-`: it is used as a label, as a journal key and, in a host, as the basis of a directory, so a separator or a dot-only name is refused with `invalid-request`. A request has the same hygiene as a jury request: nothing in
it names a key; the host resolves `profile` and `spawnPreset`.

### 5.2 Order

- `"alternate"`: participants speak in the order they are listed, then again,
  up to `maxTurns`. A participant that has left is skipped; the cycle goes on
  among those that remain.
- `[ids]`: the explicit sequence of speakers, repeated cyclically up to
  `maxTurns`. Every id must be a participant. A listed speaker that has left is
  skipped.
- `"floor"`: **one speaker at a time, and who speaks next is decided by an
  injected rule**: `next(ctx) → participantId | null`, where `ctx` carries the
  thread, the active participants, how many times each has spoken and the last
  speaker. `null` ends the conversation (`stopReason: "floor-closed"`). The core
  ships the rule as a port only. A host may offer named rules; the daemon offers
  `"least-spoken"` (default: the active participant that has spoken least,
  ties broken by list order), `"round-robin"`, and `{ moderator: id }` (the
  moderator speaks, names the next speaker with a line `NEXT: <id>`, that
  participant speaks, and the moderator takes the floor again; a moderator reply
  that names nobody valid ends the conversation with `floor-closed`). In step-by-step mode the caller is
  the rule: it names the speaker in each `conversation_turn` (section 7).

The first speaker is the first listed participant (the first of the list for
`[ids]`), unless the rule says otherwise. A speaker never receives its own
replies as incoming text: it sees the thread since its last call, minus
itself.

### 5.3 Stop

Every conversation ends with exactly one `stopReason`. Rules are checked after
each reply enters the thread, in this order:

| `stopReason` | Condition |
|---|---|
| `end-marker` | A reply contains `stop.endMarker` (case-sensitive substring). The reply enters the thread, marker included; nobody speaks after it |
| `max-spend` | Metered spend reached `stop.maxSpendUsd`. Only metered billing counts; a participant billed by subscription adds nothing |
| `max-turns` | `stop.maxTurns` replies are in the thread |
| `total-timeout` | `stop.totalTimeoutMs` elapsed. The reply in flight is abandoned and not entered |
| `no-participants` | Fewer than `minParticipants` remain after a drop |
| `floor-closed` | The `"floor"` rule returned `null` |
| `caller-closed` | The caller closed a step-by-step conversation (section 7) |
| `interrupted` | The run was aborted, or the process stopped. Not a final state: the conversation can be resumed (section 10) |

`maxTurns` counts replies in the thread, whoever produced them (including a
participant taken over by the caller). A turn that ends in a drop does not
count. `turnTimeoutMs` is the time allowed for one participant to answer one
call.
`totalTimeoutMs` is measured per run of the conversation and carried across
a resume only for a conversation that was **closed** (the duration recorded in
its `stop` turn is added back); a conversation that was interrupted writes no
`stop` turn, so its clock starts again at zero on resume.

A conversation stopped by `max-spend` is not `interrupted`: calling again with
`resume` and a higher `maxSpendUsd` replays the journal for free and goes on,
while with the same cap it stops again at once. Same behaviour as the jury's
`cost-cap`.

### 5.4 The participant port

```
interface ParticipantPort {
  call(call: ParticipantCall): Promise<ParticipantReply>
}
```

`ParticipantCall`: `participantId`, `spec` (the participant as given), `seq`
(the slot being filled), `prompt` (what to send for this turn: the incoming
replies since the participant's last call, each labelled with its speaker's
`label` or `id`), `context` (instructions, subject and the full thread so far),
`freshSession` (true on the first call of this run for this participant, and
after a resume), `retry` (true on the one retry), optional `amendment`
(`{ kind: "replaced", replacement } | { kind: "withdrawn" } | { kind: "revision", instruction, previous }`;
the first two are set on the call that follows a reply the caller replaced or
withdrew, the participant being told its last reply was replaced by that text,
or was not heard; `revision` is set on the call that IS a rewrite request, see
section 7), `timeoutMs`,
`signal`.

A host that runs a stateful session sends `context` only when `freshSession` is
true; a stateless port sends it every time (same rule as the jury).

`ParticipantReply`: `{ ok: true, text, cost?, sessionId?, transcriptPath? }` or
`{ ok: false, class, message?, cost? }`, with the classes of section 6. `cost`
is `{ inputTokens?, outputTokens?, usd?, billing: "metered" | "subscription" }`.

A participant is one of three things, all behind this port: a **hosted
session** (the daemon's seat host, section 8), a **direct call** (a plain
function over a model API), or a **test double** (the package ships
`createFakeParticipant`, scripted replies and scripted failures, used by its own
tests and by the tests of consumers).

### 5.5 The result

`runTurns` returns a `ConversationReport`:

| Field | Content |
|---|---|
| `status` | `done` (a stop rule other than `interrupted` ended it) or `interrupted` (resumable) |
| `stopReason` | One value of section 5.3 |
| `thread` | The replies, oldest first: `seq`, `participantId`, `content`, `source` |
| `cost` | Per participant: tokens, dollars when metered, `subscription` otherwise; total; duration |
| `traces` | Session ids and transcript paths per participant, fingerprint of participants and instructions, protocol version |
| `dropped` | Participants that left, with the `seq` they failed at and a class (section 6) |
| `recipients` | The participants that received the subject, with their exposure |
| `turnsByParticipant` | How many replies each one has in the thread |
| `journal` | Location of the journal, when the journal port has one |

`rounds` keeps its own result (`RoundsResult`), unchanged.

## 6. Participant outcome classes

The same classes, with the same meaning, as the jury's juror outcome classes
(`DROP_CLASSES`), because they are one list shared by both packages:

| Class | Meaning |
|---|---|
| `spawn` | The session or call could not be started |
| `empty` | The participant answered nothing |
| `timeout` | No answer within `turnTimeoutMs` |
| `invalid-json` | A structured answer was required and none could be read, even after the one retry |
| `schema` | JSON was read but invalid for the shape asked, even after the one retry |
| `unreadable` | The participant reports it could not read part of its package |
| `policy` | Excluded before any sending: exposure not allowed, or a refused routing |

A free-text reply cannot be `invalid-json` or `schema`: those classes are used
only where a structured answer is required (`rounds`). One retry, asking for the same thing again and nothing more, applies
to `empty`, `timeout`, `invalid-json` and `schema`; `spawn`, `unreadable` and
`policy` are final at once. A participant that fails after its retry leaves
with that class, at that `seq`, and the thread goes on without it.

## 7. Two ways to drive the same core

The core has two entry points over the same state and the same journal.

- **In one go**: `runTurns(request, deps) → ConversationReport`. The
  conversation runs to a stop reason alone.
- **Step by step**: `createConversation(request, deps)` returns a handle with
  `propose(speaker?)`, `accept(proposalId)`, `replace(proposalId, content)`,
  `revise(proposalId, instruction)`, `withdraw(proposalId)`, `say(participantId, content)`, `hold(participantId)`,
  `release(participantId)`, `state()` and `close()`. The caller decides after
  every reply.

Step-by-step rules:

- **One pending proposal at a time.** `propose` asks the next speaker (the one
  the caller names, or, without a name, the one `order` gives; with
  `"floor"` the caller must name it) and returns its reply **without entering
  it into the thread or the journal**. Until the caller acts, nobody else
  speaks and nothing is shown to any other participant.
- `accept` enters it (`reply`, `source: "participant"`). `replace` enters the
  caller's text instead (`reply`, `edited: true`) and journals the original as
  `retracted`. `withdraw` enters nothing and journals the original as
  `retracted`. After a `replace` or a `withdraw` the speaker's **next** call
  carries `amendment` (section 5.4); the other participants only ever see what
  entered the thread. The proposal's cost is spent and counted either way.
- **Revise.** `revise(proposalId, instruction)` asks the **same participant**
  (same session on a stateful host: `freshSession` is false) to rewrite the
  pending proposal following the caller's `instruction`. The call carries
  `amendment: { kind: "revision", instruction, previous }`; the prompt asks for
  a rewrite and no new replies are sent with it. On success the original is
  journalled `retracted` with `reason: "revised"` and the `instruction`, and a
  **new** proposal (new `proposalId`, same slot `seq`) is pending, still to be
  accepted, replaced, withdrawn or revised again; the other participants never
  see the original or the instructions. The original is journalled only once
  the rewrite arrived, so an interruption in the middle of a revision leaves the
  journal as if the revision had not started (on resume the turn is simply
  asked again). On failure (after the usual single retry of an empty, late or
  malformed answer) the original **stays pending** and `revise` fails with
  `revision-failed`; the caller may accept, replace, withdraw or try again. The
  cost of every attempt is counted. **Bound:** at most
  `maxRevisionsPerTurn` attempts per turn (`ConversationDeps`, default 3; `0`
  turns revision off); past it `revise` fails with `revision-limit`. Failed
  attempts count and are journalled (`revision-failed`, with `seq`, `class`,
  `message`, `cost`); on resume the count is rebuilt from the journalled `revised`
  and `revision-failed` turns of the slot being asked.
- **Take over a participant.** `hold(id)` makes the caller speak for that
  participant: the port is not called for it, `say(id, content)` enters its
  replies (`source: "caller"`, cost zero), and the other participants see them
  like any reply. `release(id)` gives it back; its session, if any, is told the
  replies it missed as incoming text. `hold` and `release` are journalled, so
  they survive a resume. A held participant counts toward `maxTurns`, and
  `end-marker` applies to what the caller says.
- The stop rules of section 5.3 apply after every `accept`, `replace` and
  `say`. Once a stop reason is set, `propose` and `say` fail with
  `conversation-stopped`; `close` still works.
- `close()` ends the conversation with `stopReason: "caller-closed"` when none
  was set, writes the `stop` turn and returns the `ConversationReport`.

## 8. The daemon seat host (described here, built in step 2)

The daemon generalises its juror host (`jury-juror-host.ts`) into a **seat
host**: one `ParticipantPort` per conversation run, each participant a child
session of the daemon, started through the same session spawn and waited on
with the same wait the review and jury hosts use (`session-host-shared.ts` is
the shared part). The juror host becomes a thin case of the seat host: a juror
is a seat answering structured ballots. `jury_run`, `jury_status` and
`jury_cancel` and every jury test stay as they are.

A seat session lives for the whole conversation (its first call carries the
context, the next ones only the incoming replies); a session that died is
replaced by a fresh one that receives the whole context and the whole thread
again.

**Fixed values of a seat.** None of these is a request field and no request
can change them:

| Value | Fixed at |
|---|---|
| Posture | `read-only`; role `executor`; no worktree; no dedupe |
| Daemon tools | None: no MCP server, no daemon tool, no skill, no bundle. A seat cannot start a session, run a command that writes, or call `conversation_*`, `jury_*` or any other tool of the daemon |
| Workspace rules | **Not injected**: the workspace `RULES.md` and any standing instruction of the operator never reach a seat |
| Context profile | The lean profile |
| Working directory | A **temporary directory made for this seat**, containing **only its package**: its `instructions`, its `context` and its `files`. Never the caller's checkout, never another seat's directory, never the subject's `root`. Removed when the conversation ends |

(Unlike a juror, a seat has no `subject.root`: what a seat may know is its
package, nothing more.)

**Refusals, made before anything is sent**, each as a drop of class `policy`
with a message that says why:

- a seat that runs a Claude model (by `family`, `model`, `harness` or the
  adapter behind the profile) through an aggregator key such as OpenRouter:
  Claude goes through its own adapter and a subscription, never an aggregator
  (same check as the jury host);
- a seat whose `exposure` is not in `allowExposure` when `subject.sensitivity`
  is `"private"` (section 9);
- a seat whose provider wallet was declared empty is a `spawn` drop (same as
  the jury host).

A per-profile concurrency limit (same semaphore and same host-local limits as
the jury) queues calls instead of tripping a shared quota. Which model, access
profile and spending cap a deployment really uses is local host configuration;
the repository carries only neutral examples.

## 9. Data leaving the process

Same vocabulary, same rule as the jury, in the same words. Every participant
carries an `exposure`. A `private` subject is sent only to participants whose
exposure is in `allowExposure`; any other leaves with class `policy` before
anything is sent. A `public` subject goes to every participant and ignores
`allowExposure`. The report lists the recipients. A participant without an
explicit `exposure` is `third-party` and `allowExposure` defaults to
`["local"]`: a `private` subject with default settings reaches only
participants explicitly marked `local`, and if fewer than `minParticipants`
remain the conversation ends with `no-participants`. That is the safe
behaviour, not a bug.

The refusal is made for **every** participant before the first call: a
conversation is never started with the allowed ones while the others are
silently left out, unless the request says so with `partial: true`, in which
case the refused ones are listed in `dropped` and the others go on. Without
`partial`, any refusal ends the open call with `policy-refused`.

The thread itself is shared: whatever one participant says is shown to the
others. A reply never carries more than the sender was given; what each
participant knows is decided by the caller, in the `context` and `files` it
puts in each package. The core does not redact anything: removing personal
data is the caller's job before the request is built.

## 10. The tools of the daemon

Two ways to call it, both on top of the seat host. All tools answer one JSON
text content. An error is `{ "error": "<message>", "code": "<code>" }` with the
MCP error flag set; the codes are at the end of this section.

### Step by step

`conversation_open`: `{ request, resume?, maxSpendUsd? }` → opens the
conversation, validates the request, applies section 9, and returns
`{ conversationId, status: "open", participants: [{ id, exposure, held }],
recipients, dropped, journal, spentUsd }`. Nobody has spoken yet. `request` is
a `ConversationRequest` with `order` defaulting to `"floor"` here (the caller
decides). `resume: <conversationId>` reopens an interrupted or closed one from
its journal (below); `maxSpendUsd` replaces the ceiling of `request.stop`, as
with the jury's cap.

`conversation_turn`: `{ conversationId, action?, speaker?, proposalId?,
content? }`. `action` is one of:

| `action` | Needs | Effect |
|---|---|---|
| `propose` (default) | `speaker` for `"floor"`; optional otherwise | The next speaker answers; returns `{ proposal: { proposalId, speaker, seq, content, cost, sessionId } , pending: true }`, or, when the speaker failed after its retry and left, `{ dropped: { participantId, class, message? } }`. Nothing entered into the thread yet |
| `accept` | `proposalId` | Enters the pending reply. Returns `{ seq, stopReason?, spentUsd, turnsByParticipant }` |
| `replace` | `proposalId`, `content` | Enters `content` instead; the original is journalled as `retracted` |
| `revise` | `proposalId`, `instruction` | The same participant rewrites its proposal following `instruction`; returns `{ proposal, pending: true }` with a new `proposalId` (the original is journalled `retracted`, `revised`). On `revision-failed` the original stays pending. Bounded by `maxRevisions` of `conversation_open` (default 3) |
| `withdraw` | `proposalId` | Enters nothing; original journalled as `retracted` |
| `say` | `speaker`, `content` | Enters a reply as that participant, which must be held |
| `hold` / `release` | `speaker` | Takes over a participant, or gives it back |

Every answer also carries `status` (`open` or `stopped`), `stopReason` when
set, `spentUsd`, and `thread` (the last replies, at most 20; the whole thread
is in the journal).

`conversation_close`: `{ conversationId, reason? }` → closes (`caller-closed`
when no other reason was set), kills the seat sessions, removes the temporary
directories and returns the `ConversationReport`. A conversation left open past
the host's idle limit (a host-local value) is closed `interrupted`, so it can be
resumed.

### In one go

`conversation_run`: `{ request, resume?, floor?, wait?, maxSpendUsd?, batchMaxSpendUsd? }`
→ returns `{ conversationId, status: "running" }` at once; `wait: true` blocks
until the report. `order` defaults to `"alternate"`; `"floor"` requires a
named rule, given as `floor` (`"least-spoken"` by default, `"round-robin"`,
`{ moderator: <id> }`).
`batchMaxSpendUsd` caps the metered spend of the whole `request.batchId` and
lowers each conversation's own cap.

`conversation_status`: `{ conversationId, full? }` → live progress (replies so
far, spend, who is speaking), then the full `ConversationReport` once settled.
Reads a step-by-step conversation as well.

`conversation_cancel`: `{ conversationId }` → stops a running or open
conversation, kills its sessions. The conversation is `interrupted` and
resumable.

### Error codes

| `code` | When |
|---|---|
| `invalid-request` | The request does not validate (message lists the fields) |
| `unknown-conversation` | No such `conversationId` |
| `conversation-stopped` | `propose` or `say` after a stop reason was set |
| `pending-proposal` | `propose` while another proposal waits |
| `no-pending-proposal` | `accept`, `replace`, `revise` or `withdraw` with no pending proposal, or a stale `proposalId` |
| `revision-limit` | `revise` past the per-turn bound (`maxRevisions`) |
| `revision-failed` | `revise` whose rewrite failed or came back empty; the original is still pending |
| `unknown-participant` | `speaker` is not a participant, or it has left |
| `speaker-required` | `propose` under `"floor"` without a `speaker` |
| `not-held` | `say` for a participant the caller has not taken over |
| `already-held` | `hold` on a held participant; or `propose` for a held one |
| `policy-refused` | Section 9, without `partial` |
| `journal-mismatch` | `resume` with a journal of another request or another scheduler |
| `not-resumable` | `resume` of a conversation that is running |

### Resume after a daemon restart

Each conversation has a run record written by the host (request, status, spend,
session ids, journal path) and its journal file. At start, the daemon marks
every record still `running` or `open` as `interrupted`. `conversation_run` or
`conversation_open` with `resume: <conversationId>` then:

1. refuses a journal that does not match the request (`journal-mismatch`);
2. rebuilds the thread, the spend, the counts per participant and the held
   participants from the journal: no participant is called for what is already
   there;
3. restarts in **fresh sessions**: each participant is called with
   `freshSession: true`, the full context and the whole thread so far, and goes
   on from the next slot;
4. forgets what was never journalled: a proposal that was pending is lost and
   asked again, and a turn in flight is replayed.

A conversation already stopped for a rule other than `interrupted` is not
reopened, except after `max-spend` with a higher ceiling, or `max-turns` with a
higher `stop.maxTurns` in the resumed request (the one field of the request a
resume may change, with `maxSpendUsd` and `totalTimeoutMs`).

## 11. Tests expected at step 1

All with fake participants (`createFakeParticipant`); each must **fail without
the code** it covers.

| # | Test |
|---|---|
| 1 | **Alternation held**: with three participants, the speakers are `a, b, c, a, b, c…`; a listed `[ids]` order and `"floor"` with an injected rule are followed exactly; a participant never receives its own replies as incoming |
| 2 | **Stop on conclusion**: a reply containing `endMarker` enters the thread and ends the run with `end-marker`; nobody speaks after it |
| 3 | **Stop at the ceilings**: `max-turns` stops after exactly `maxTurns` replies; `max-spend` stops once metered spend reaches the cap, and a subscription participant adds nothing; `total-timeout` abandons the reply in flight |
| 4 | **Participant dropped on the way**: a participant that fails after its retry leaves with its class, at its `seq`; alternation goes on among the rest; with fewer than `minParticipants` left the run ends with `no-participants` |
| 5 | **Resume after interruption**: a run interrupted mid-thread, resumed with the same journal, calls no participant for the replies already journalled, passes `freshSession: true` and the whole thread, and ends with the same thread as an uninterrupted run |
| 6 | **One file journal for both schedulers**: a file-backed `JournalPort` (the package ships none, so the test suite carries a small test-only one with the same one-JSON-line-per-turn and torn-last-line behaviour as the daemon's `createFileJournal`; the same test is repeated at step 2 against the daemon's own) (not only the memory one) serves a `rounds` run and a `turns` run; each is read back and resumed from it; a `turns` journal given to `rounds` (and the reverse) is refused with `journal-mismatch` |
| 7 | **The jury's tests unchanged**: `jury.test.ts` and `rounds.test.ts` pass with no edit, the jury importing `rounds` from the package through its re-export |
| 8 | **Privacy**: a `private` subject is never sent to a participant outside `allowExposure` (the fake records what it was sent: nothing); a `public` one ignores `allowExposure`; `partial: false` refuses the whole open |
| 9 | **Step by step**: `propose` leaves the journal untouched; `replace`, `revise` and `withdraw` journal a `retracted` turn the other participants never see, and the next call of the speaker carries `amendment`; `hold` / `say` / `release` are journalled and survive a resume; a second `propose` while one is pending fails with `pending-proposal` |

At step 2 (seat host and tools), outside this package: two agents of different
families hold a real conversation on an invented subject; a seat cannot write a
file or call a daemon tool (test); a Claude seat through OpenRouter is refused;
a seat not allowed for a `private` subject is refused before sending; no
workspace rule leaves the daemon; resume after a daemon restart; the private
names check is green; the review and the jury still pass their tests.

## 12. Example

A neutral one, to ship with the core as `packages/conversation/examples/`:
two invented participants discussing an invented subject.

```json
{
  "participants": [
    { "id": "participant-a", "instructions": "You argue for a four-day week. Answer in two sentences.", "context": "Invented case: a small studio of 12 people.", "profile": "<your-profile-id>", "exposure": "local" },
    { "id": "participant-b", "instructions": "You argue against it. Answer in two sentences. When you are convinced, write DONE.", "context": "Invented case: a small studio of 12 people.", "spawnPreset": "<your-preset>", "exposure": "local" }
  ],
  "order": "alternate",
  "stop": { "maxTurns": 8, "endMarker": "DONE", "maxSpendUsd": 0.5, "turnTimeoutMs": 120000, "totalTimeoutMs": 900000 },
  "subject": { "title": "Four-day week", "sensitivity": "public" }
}
```

A generic interview between an `interviewer` and a `candidate`, both invented,
is the same request with two other `instructions`.

## 13. Out of scope

- **Voice**: no speech synthesis, no audio, no listening. A consumer reads the
  journal and does what it wants with the text.
- **Scoring**: no grade, no criteria, no agreement. That is the jury's work,
  on a journal this package produces.
- **A new AIP**: none. Only AIP-24 (peers mode) is amended later, as written
  in the preamble.
- Launching sessions, reading host configuration, per-profile concurrency,
  batch spending caps, routing rules, and the file journal are host duties.
  The package exports types and functions only.
- What each participant is allowed to know: decided by the caller when it
  builds the packages; the core does not judge it.
