# Fewer orchestrator wake-ups: rules first, then a small classifier

**Date:** 2026-12-12
**Status:** Design. Most of the rules layer is already shipped; this note
records it and scopes the remaining trainer/rollout work.
**Scope:** The pre-wake triage of session-follow digests (and, by the same
switch, sentinel delivery): how an orchestrator stops being woken for events
that ask for nothing.
**Code base:** `agentproto/ts` `main` @ `8fce9f2a3`.
**Specs:** AIP-60 SENTINEL (`match`, the sentinel side), the delivery kernel in
`packages/delivery`.

Paths are relative to `packages/` unless stated otherwise.

---

## 1. Problem

An orchestrator that follows many sessions is woken dozens of times an hour,
and most digests ask for nothing: a turn-end that is the echo of a report it
already received, a cron that already reported success, a session it
deliberately stopped. Waking on every event burns context and money and
trains the operator to ignore the inbox.

The fix is **not** a better prompt: a prompt-level "only wake me if it
matters" is unverifiable and costs a model call per event. The fix is a
pre-wake filter that is deterministic, visible, auditable, and can be
extended by a small classifier later.

## 2. What already exists (cite before inventing)

The deterministic layer is shipped and documented. Do not rebuild it.

| Piece | Where | What it does |
|---|---|---|
| Triage engine | `runtime/src/follow-triage.ts` | Pure, LLM-free classification of one follow event into `wake` / `fyi` / `drop`. |
| Rules | `follow-triage.ts:219` `TRIAGE_RULES`; `classifyFollowEvent` at `:257` | `ownTaskChanges`, `operatorExit`, `cronOk`, `reportedTurnEnd`, `emptyTurnEnd`, `ownPr`; fixed order, first match wins. |
| Always-wake floor | `follow-triage.ts:235` `followFloor`, `:494` | `awaiting-input`, `crashed`, a turn-end carrying a question: never downgraded, no classifier may override. |
| Classifier hook | `follow-triage.ts:110` `FollowTriageClassifier` (`command` or `url`), `:345` | Extension point; on timeout/error/unparsable answer the rules decide. Only in the daemon config, never reachable from `session_follow`. |
| Delivery classifier | `delivery/src/types.ts:46` `Classifier`, `delivery/src/level.ts` `computeLevel` | The shared 0–3 level model; `session-lifecycle` classifier at `follow-triage.ts:507`. |
| Cron outcome fact | `runtime/src/cron-run-triage.ts` | Matches a command cron's `cron:<jobId>` label to its run to answer "did it finish OK". |
| Wiring | `runtime/src/session-follow.ts:1198-1361` | Resolves per-follow triage, classifies, parks fyi digests, writes the ledger. |
| Config | `runtime/src/config-schema.ts:1868` (`follow.triage.enabled`, `reportWindowMs`) | Daemon default; a follow's own `triage` block overrides per field. |
| Delivery apply | `docs/cli/guides/session-follow.md` | Shadow by default; `delivery.apply.types` turns a level into a tier. |
| Training data | delivery ledger `~/.agentproto/delivery-ledger.jsonl` (`delivery/LEDGER.md`) | One line per digest entry with level, rule, repeatKey, messageId. `follow-triage.jsonl` is no longer written. |

**Bottom line:** the "règles d'abord" half is done. What remains is the
classifier half: a **training set** (events and the "RIEN" — the ones that
should not wake), a **small model**, and a **safe rollout** that can never
silence the always-wake floor.

## 3. Options for the classifier

### A. Rules only (status quo)
Pro: deterministic, free, auditable. Con: the long tail (an event type the
rules do not name) still wakes; each new pattern is a code change.

### B. Rules + a local heuristic scorer
Pro: no model, no data pipeline. Con: still hand-written; a scorer that is
not learned is just more rules.

### C. A small trained classifier behind the existing hook
Pro: handles the long tail without touching the rules; the hook already
falls back to rules on any failure, and the floor is applied before it.
Con: needs labelled data and a training/eval loop.

### D. A general LLM per event
Pro: no training. Con: one model call per event defeats the purpose (cost,
latency) and is exactly what the current design avoids.

## 4. Recommendation — C, with A as the permanent floor

Keep the rules as the default and the safety net. Train a **small** classifier
on the ledger and put it behind `follow.triage.classifier`, where it can
only **refine** a decision, never override the floor.

### 4.1 Dataset

Source: the delivery ledger (already append-only). Build an export that
pairs each event with:

- the event fields the rules consume (`follow-triage.ts:166` `TriageEvent`):
  `event`, `sessionId`, `label`, `awaitingInput`, `empty`, `reason`,
  `detail`, `floor`;
- the rule the rule-layer chose (`rule`) and its level;
- the **outcome label**: `wake` / `fyi` / `drop`, derived from what actually
  happened — did the follower open/act within a window, was it acked, was it
  parked and ignored. A "RIEN" is an event the follower never acted on.

Rules produce a strong prior; the model only needs to learn the residual.
Never train on the floored events (they are always wake).

### 4.2 Model and interface

Reuse the existing `Classifier` contract (`delivery/src/types.ts:46`): a
classifier id, the envelope types it handles, and `classify(env, ctx)`
returning a `Level | undefined`. Wrap the trained model in the
`session-lifecycle` classifier (or a sibling) so the delivery kernel's
`computeLevel` and ledger need no change.

Ship it as the `command` classifier (a small local binary or script reading
the event JSON on stdin) rather than a new runtime dependency; the hook
already supports both `command` and `url`.

### 4.3 Safe rollout

1. **Shadow.** Classifier on, `delivery.apply.types` empty: the ledger
   records the model's verdict with `applied: false`, delivery is unchanged.
   Compare model vs rules on live traffic.
2. **Rules + model disagreement.** Apply only where the model **agrees**
   with the rules (no behaviour change) to validate plumbing.
3. **Model narrows only.** Let the model downgrade `wake → fyi` (never
   `→ drop`, and never on a floored event) once the shadow data shows a
   false-negative rate under an agreed threshold.
4. **Model may drop non-floored fyi** last, with a per-type switch.

Every stage is reversible with one config key. The floor is applied before
any classifier, so no stage can silence `awaiting-input` / crash / a question.

## 5. Steps

1. **Export.** Add a small job that reads `delivery-ledger.jsonl`, filters
   `producer: "follow"`, joins the event fields it carries, and writes a
   labelled dataset. (Read-only; no daemon change.)
2. **Labelling.** Define "acted on" precisely (open/ack/child spawned within
   N minutes) and record the window in the dataset. Keep the negative class
   ("RIEN") explicit.
3. **Train + eval.** Small model, held-out by time (not random) to avoid
   leakage; report precision/recall per event type and a confusion matrix
   against the rules.
4. **Serve.** Wrap in a `command` classifier; keep the rules as the
   fallback. Log the model id/version in the ledger line so a regression is
   attributable.
5. **Roll out** in the four stages above, one event type at a time.
6. **Retire** nothing: the rules stay. A future operator can turn the
   classifier off and keep the deterministic behaviour.

## 6. Tests

- **Floor is untouchable**: a `crashed` / `awaiting-input` / question
  turn-end is `wake` even when the classifier says `drop`; the classifier
  is not even called (`follow-triage.ts:494` returns before it when a floor
  is present).
- **Fallback**: a classifier that times out, exits non-zero, or answers
  garbage yields the rule decision (no wake lost).
- **No widening**: a classifier returning `wake` on a rule `drop` does not
  resurrect a hidden event when the type is not opted in (the digest merge
  is unchanged).
- **Ledger**: every classified event writes one line with `rule`
  (`classifier:<base>` when it fired), `level`, and the message id.
- **Dataset**: the export drops floored events from training, keeps the
  negative class, and is reproducible from a fixed ledger fixture.
- **Eval gate**: a model that regresses recall on `wake`-worthy events under
  the held-out set is not promoted (a CI check on the exported metrics).

## 7. Open questions

- Is the "acted on" label available cheaply, or do we need an explicit
  operator feedback (a thumbs-down on a wake)? (Lean: start with
  open/ack/child-spawn within the window; add explicit feedback only if the
  label is too noisy.)
- Local model vs hosted small model? (Lean: local for cost and privacy; the
  `command` hook makes it swappable.)
- Do sentinels share the same dataset and model? (Lean: yes — same
  `Classifier` contract, same ledger; keep the per-type switches separate.)
- Where does the trained model live? (Lean: an installed artifact with a
  pinned digest, never fetched at wake time.)
