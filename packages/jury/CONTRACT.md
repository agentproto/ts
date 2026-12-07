# `@agentproto/jury` — contract

Status: draft, version 1. This file is the interface of the jury primitive and
it is design-first: the package `@agentproto/jury` is not published yet (the
directory holds a private placeholder until the core lands in a following
change). The core, the daemon host and every consumer will cite this file; a
change to a field, a status or a rule starts here.

Governing spec: the jury is meant to be an extension of AIP-24 (Assembly), to
be proposed as an amendment once two consumers run on this code. There is no
separate jury AIP.

A **jury** is a small panel of independent jurors that score one subject
against a list of criteria. Jurors first score **blind**, then see each other's
anonymised scores and reasons, then debate for a bounded number of rounds. The
output states, per criterion, either a score every remaining juror agrees on or
an explicit disagreement. An average is never presented as agreement.

The package is pure: it reads no file, opens no socket and starts no session.
Each juror is an injected port (`JurorPort`); the host decides what answers.

## 1. Vocabulary

Use these words for jury objects, in code, docs and messages:

| Word | Meaning |
|---|---|
| `juror` | One participant of the jury (a model behind an access profile) |
| `ballot` | The scores, reasons and evidence one juror returns for one round |
| `criteria` | The list of things scored, with a scale each |
| `JuryRequest` / `JuryReport` | The input and the output |

Do not use `verdict`, `lane`, `rubric` (the review spec) or `judge`, `rung`,
`decision` (the decision spec) for jury objects: those words belong to other
specs. The same goes for `chair`'s output: it is a ballot, not a verdict.

## 2. `JuryRequest`

| Field | Content |
|---|---|
| `subject` | `title`; `parts` (each `{ id, kind: "text" \| "file" \| "image", label?, text?, path? }`); optional `context`; `sensitivity` (`"public"` or `"private"`); optional `root`. Text is given inline. A file or an image is given as a path relative to `root`, which becomes the working directory of the juror sessions; the host checks that every path exists before launching anyone. A juror that cannot read a part says so (`unreadable`): its ballot is invalid, it does not score blind a subject it has not seen |
| `criteria` | At least one entry: `id`, `label`, optional `description`, `scale` (`min`, `max`, `step` default 1; 0 to 1 is a binary criterion), optional `anchors` (a description per level), `evidence`: `"quote"` (a quotation from the text parts), `"region"` (a described area of an image) or `"none"` |
| `jury` or `jurors` | Either `jury`, the name of a jury defined in a host-local file the host resolves before calling the core, or `jurors`, the inline list. A juror is `{ id, harness?, model?, profile?, spawnPreset?, effort?, family?, role?, exposure? }`. `profile` is an opaque string: the core never reads it, the host passes it at launch. `spawnPreset` names an existing single-launch preset. `role` is `"juror"` (default) or `"chair"`. `exposure` is `"local"`, `"first-party"` or `"third-party"` (default `"third-party"`, the most restrictive; see section 6 for how it interacts with `allowExposure`). A request never carries a key or a secret |
| `protocol` | See below |
| `facts` | Results of scripted checks made by the app, given to the jurors as established facts (`{ id, text }[]`) |
| `exclude` | Models or families to leave out of the jury (typically the author of the subject), matched against a juror's `model` and `family` |
| `batchId` | Optional label grouping several juries run together (host-side spending cap) |

`redact` is not a request field: removing personal data is the app's job,
before the request is built. The core only sees the already-cleaned subject.

### `protocol`

| Field | Default | Content |
|---|---|---|
| `kind` | `"deliberation"` | `"deliberation"`, `"vote"`, `"chair"` or `"blind-only"` (section 5) |
| `maxRounds` | `2` | Debate rounds after the blind round. A juror therefore answers at most `1 + maxRounds` times |
| `tolerance` | `0` | Largest spread (max − min) still called agreement |
| `anonymize` | `true` | Jurors appear to each other as "Juror A, B, …" |
| `escalate` | `"always"` | `"always"`: every open criterion goes to debate. `"on-disagreement"`: only criteria whose spread exceeds `escalateThreshold` do |
| `escalateThreshold` | none | Required when `escalate` is `"on-disagreement"` |
| `minJurors` | `2` | Fewest valid jurors for a result to count |
| `roundTimeoutMs` | none | Time allowed for one juror in one round |
| `totalTimeoutMs` | none | Time allowed for the whole jury |
| `maxCostUsd` | none | Spending cap for this jury. A cap per batch is enforced by the host, which lowers this value |
| `allowExposure` | `["local"]` | Exposure levels a `private` subject may be sent to |
| `reasonMaxChars` | `280` | Cap applied to every reason shown to another juror |

Which model, access profile and spending cap a deployment really uses is local
host configuration. The repository will carry only a neutral example,
`packages/jury/examples/juries.example.json`, which arrives with the core (it
is not part of this contract-only change).

## 3. `JuryReport`

| Field | Content |
|---|---|
| `status` | `consensus`: every criterion has `agreed: true`. `partial`: at least one, not all. `split`: none. `incomplete`: fewer than `minJurors` valid jurors, whatever else happened. `interrupted`: the run was aborted or ran out of total time; it can be resumed (section 7). The chair never counts toward `minJurors` |
| `blind` | Per juror and per criterion: score, reason, quotations and their check. Round zero, never modified afterwards |
| `debate` | Per round and per juror: criterion, `keep` or `revise`, score, argument, and the juror answered |
| `final` | Per criterion: `score: number \| null` (`null` when there is no agreement, including on a binary criterion), `agreed`, `method` (`consensus`, `vote`, `chair`, or `null`), `range`, `dissent`. `method` is `"consensus"` whenever the remaining jurors' scores are within `tolerance`, whichever round that happens at, including the blind round and including in the `vote` and `chair` variants; `"vote"` and `"chair"` appear only when that rule settled a criterion that was still open, so they never appear in `blind-only`. `null` means not agreed |
| `changes` | One entry per score change: juror, criterion, from, to, round, reason, `unexplained` flag, the juror it moved toward |
| `influence` | Per criterion, who moved toward whom; how many moves went toward the juror with the longest reason |
| `reference` | Mean and median of the blind scores, for comparison only. Never a result |
| `disagreements` | Criteria left open, with every juror's position |
| `cost` | Per juror: tokens, dollars when metered, `subscription` otherwise; total; duration |
| `traces` | Session ids, transcript paths, fingerprint of the criteria and of the instructions, protocol version |
| `dropped` | Jurors that left, with the round and a class (section 4) |
| `recipients` | The jurors that received the subject, with their exposure |
| `journal` | Location of the journal, when the journal port has one |
| `stopReason` | Present when a rule other than agreement or `maxRounds` ended the run `"no-movement"` (nobody changed a score during a round) or `"cost-cap"` (the spending cap was reached). Neither changes `status`: it is computed from what is settled at that point, and criteria still open are disagreements. A run stopped by `"cost-cap"` is not `interrupted`; calling again with `resume` and a higher `maxCostUsd` replays the journal for free and continues the debate, while with the same cap it stops again at once |

## 4. Juror outcome classes

A juror leaves the jury with exactly one class, at the round where it failed:

| Class | Meaning |
|---|---|
| `spawn` | The session or call could not be started |
| `empty` | The juror answered nothing |
| `timeout` | No answer within `roundTimeoutMs` |
| `invalid-json` | No JSON could be read, even after the one retry |
| `schema` | JSON was read but the ballot is invalid, even after the one retry |
| `unreadable` | The juror reports it could not read part of the subject |
| `policy` | Excluded before any sending: exposure not allowed, or listed in `exclude` |

Rules:

- A ballot is validated **as a whole**. A score outside the scale, a score off
  the step, an unknown criterion, a duplicated criterion or a missing criterion
  makes the whole ballot invalid. No partial score is kept silently.
- Reading is tolerant: JSON inside a code fence, or surrounded by prose, is
  accepted. An unreadable or invalid answer gets **one** retry that asks for
  the same table again and nothing more. The retry applies at every round.
- If the chair fails (any class above, including `policy`), nothing is invented:
  the criteria still open keep `score: null`, `agreed: false`, `method: null`
  and stay in `disagreements`; the chair is listed in `dropped`. The status is
  computed as usual from the criteria that did settle, and is not `incomplete`
  on that account, because the chair does not count toward `minJurors`.
- A juror that leaves at round 1 or 2 keeps its blind ballot in `blind` for the
  trace but is out of the computation of `final`: agreement is among the
  remaining jurors. If fewer than `minJurors` remain the status is
  `incomplete`, and nothing that did not run counts as agreement.

## 5. Protocol and agreement rules

- **Blind round (round 0).** All jurors in parallel, each in its own fresh
  session, without knowing who the others are. A required quotation is checked
  by the core against the text parts (whitespace-normalised, exact otherwise).
  A missing quotation is flagged, not fatal; a ballot that omits a required
  quotation field is invalid.
- **Reveal.** A table of scores and reasons limited to criteria still open,
  jurors anonymised. Criteria already within tolerance are closed. The order of
  jurors is shuffled for each reader, reasons are cut to the same cap, and each
  reason carries `[quote verified]`, `[quote not found]`, `[region claimed]` or
  `[no evidence required]`: evidence weighs, tone does not.
- **Debate rounds.** All remaining jurors answer at the same time (no speaking
  order). For every open criterion each one answers `keep` or `revise`, gives
  its current score, and an argument pointing at the subject or at another
  juror's argument. There is no closing pass: the score is stated every round.
  The run stops when all criteria are within tolerance, when nobody moved
  during a round, or at `maxRounds`.
- **Agreement.** At the end of a round a criterion whose scores are all within
  `tolerance` is closed. Its `score` is the lower median of the scores: always a
  score some juror gave, never a mean. Other criteria stay open and end as
  disagreements.
- **No averaging.** In every mode `final.score` is a score a juror gave, or
  `null`. The mean and the median of the blind scores appear only in
  `reference`.
- **`vote`.** Criteria still open after the debate (`maxRounds: 0` gives a
  blind vote) are settled by the median: the candidate is a median score (both
  middle scores when the count is even); it wins only if strictly more than
  half of the remaining jurors are within `tolerance` of it. A tie (two
  remaining jurors who disagree, for instance) gives `agreed: false` and
  `score: null`, listing every position.
- **`chair`.** The juror with role `chair` does not take part in the blind
  round or the debate. After them it reads every ballot and sets the score of
  each still-open criterion, with a justification for each gap with the jurors.
  Exactly one chair is required. Its answer has `method: "chair"`.
- **`blind-only`.** Only the blind round runs. The report also says which
  criteria would trigger a debate under `escalate: "on-disagreement"`, so a
  caller can re-run the same jury as a deliberation, reusing the journal.
- **Guard against herding.** A score change without a reason is accepted but
  flagged (`unexplained`). The report says whom each juror moved toward
  (`influence`). Anonymity hides the model name, not its style: this is a known
  limit.

## 6. Data leaving the process

Every juror carries an `exposure`. A `private` subject is sent only to jurors
whose exposure is in `protocol.allowExposure`; any other juror leaves with the
class `policy` before anything is sent. The report lists the recipients. A
`public` subject goes to every juror and ignores `allowExposure`. The host additionally refuses to route a
Claude juror through an aggregator key; that check lives in the host, not here.

Defaults interact: a juror without an explicit `exposure` is `third-party`,
and `allowExposure` defaults to `["local"]`. A `private` subject with default
settings therefore reaches only jurors explicitly marked `local`; every other
juror leaves with `policy`, and if fewer than `minJurors` remain the status is
`incomplete`. That is the safe behaviour, not a bug: widen `allowExposure` or
set the jurors' `exposure` on purpose.

## 7. Journal and resume

The core appends to an injected journal, in the shape of a conversation log
(`Turn`: `id`, `participantId`, `content`, `timestamp`, `meta`; the journal port
has the `append` / `read` shape of a conversation substrate). Turns are written
only when a round is **complete**, followed by a round-end marker; a half-done
round is replayed whole.

If the process stops, the run reports `interrupted`. Calling again with
`resume` and the same journal replays completed rounds from the journal (no
juror is called for them) and continues from the first incomplete round, in
fresh sessions: the port is told the session is fresh and receives the juror's
own earlier ballots. A journal made for a different subject, criteria or jury
is refused.

## 8. Out of scope

Launching sessions, reading host configuration, enforcing per-profile
concurrency, batch spending caps, and routing rules are host duties. The core
exports types and functions only.
