# Guardpoint — rules packs, evaluation, witness and replay

`@agentproto/guardpoint` implements the guardpoint profile of the AIP-65
decision contract: a rules pack is loaded and digested, compiled into AIP-65
rules judges, evaluated with seam-aware dispositions, monitored through a
witness contract, and replayed against a corpus with refusal gates.

This page is the reference for the package API and the v1 pack format. The
package README has the shorter walkthrough; the types live in
`packages/guardpoint/src/`.

## Pack format v1

A pack is a directory containing a `manifest.yaml` plus the files it declares.

### Manifest

Required fields:

- `id` — kebab-case pack identifier.
- `version` — strict semver `MAJOR.MINOR.PATCH`.
- `rules` — array of relative file paths or globs (for example
  `./rules/*.yaml`).

Optional fields:

- `seam` — seam name string.
- `question` — object; a valid choice question with `instructions` and
  two options, or the default `ok` / `fault` question is used.
- `budget` — object with optional numeric `maxLatencyMs`.
- `maxFpRateUpper95` — number between 0 and 1; replay ceiling for the 95%
  upper bound of a rule's false-positive rate.
- `modes` — object mapping a rule id to `off`, `shadow`, `warn`,
  or `enforce`.
- `patterns` — relative path to the pattern directory.
- `cases` — relative path to the replay corpus directory.
- `digest` — expected rules digest, checked after loading.

Any other manifest key is an error. Every relative path must stay inside the
pack directory.

### Rules

Each rule file is YAML with required `id`, `version` (strict semver), and
`family` (`structural` or `semantic`).

- A **structural** rule MUST carry `when`: an AIP-65 decision condition
  (`allOf`, `anyOf`, `not`, or a field comparison with `eq`, `neq`, `gte`,
  `lte`, `lt`, `gt`, `contains`) over the signals, copied facts or
  `projection.truncated`.
- A **semantic** rule must not carry `when`. It fires when at least
  `fires.min` of its `fires.signals` are true.

Either family may declare `outcome`. The default is `fault` (a matching rule
applies its first disposition and is counted as a fire). `outcome: ok` is an
explicit exemption: a matching rule decides/records `pass` instead, so it is
not counted as a fire by evaluation or replay. Use `ok` for a rule that
recognizes an allowed case and should never be reported as a fault.

Other optional fields are `fires` (object with integer `min >= 1` and a string
array `signals`), `dispositions` (array of `pass`, `annotate`, `rewrite`,
`hold`, `redirect`, `block`), `on_abstain` (`pass-counted`, `escalate`,
`hold`), and `correction` (string). Unknown keys, unknown outcomes, malformed
conditions and duplicate rule ids are load errors.

### Patterns

Each file under `patterns` is a text file with one pattern per line. Blank
lines and lines starting with `#` are ignored, except `#!` directive lines.
A pattern file loads as `{ name, patterns, directives }`, where `name` is the
file stem.

Directives are `#!` lines that must appear before the first pattern; each is
optional and they combine. Unknown or misplaced directives are load errors.

| Directive | Effect |
| --- | --- |
| `#! ignore-quotes: true` | Removes quoted spans (`«…»`, `“…”`, `"…"`, replaced by a space) and lines starting with `>` before matching. |
| `#! regex: true` | Each pattern line is a regular expression instead of a literal substring. |
| `#! regex-from: <fact>` | Takes the regular-expression lines from the named runtime fact (an array of strings supplied through projection) instead of the file body. The lines use the same safe-regex validator, folding and compilation as `#! regex: true`; the file must contain no static pattern lines and must not combine with `#! regex: true`. |
| `#! source: attachments` or `#! source: attachments:<kind>` | Matches the text of the projection's attachments (all kinds, or only `attachment.kind === <kind>`) instead of `projection.text` / `sentences`. Each attachment is split into sentences. |
| `#! require-words: <fact>` | Accepts a sentence only when it shares at least one word with an entry of the named projection fact. The fact must be an array of strings supplied by the caller at evaluation time (for example tool call inputs of a turn, or a list of known names). Words are compared with the same fold as literal patterns, words shorter than 3 characters are ignored, and matching is whole-word (not substring). A file with this directive must not contain pattern lines, and `form.<stem>.together` is always false for it. |
| `#! require-phrases: <fact>` | Accepts a sentence only when its folded words contain, contiguously and in order, the word sequence of one entry of the named string-array fact. An entry shorter than 3 characters after folding is ignored. A file with this directive must not contain pattern lines, and `form.<stem>.together` is always false for it. |
| `#! unless-listed: <fact>` | Exposes `form.<stem>.unlisted`: true when at least one pattern occurrence is not covered by any entry of the named string-array fact. The file must carry static pattern lines or `#! regex: true`; it cannot combine with `#! require-words`, `#! require-phrases` or `#! regex-from`. |
| `#! alone: <companion>` | Exposes `form.<stem>.alone`: true when at least one sentence matches this file and matches no pattern of the named companion file. The companion is another pattern file name (file stem) in the same pack, and it must use the same `source` and `ignore-quotes` settings as this file. |

Without `#! regex: true` a file keeps its literal semantics unchanged: each line
is a substring, folded with `fold`, with a letter boundary at its letter ends.
A pack that uses none of the directives keeps its digest (the digest is over file
bytes) and its verdicts.

#### Regex patterns

With `#! regex: true`, each line is compiled as an ECMAScript regular expression
with the `u` flag and tested against the folded sentence (see `fold`: lowercase,
no accents or ligatures, collapsed whitespace). The source line is **not**
folded, so write it in folded form (`verifier`, not `Vérifier`) and escapes such
as `\S` keep their meaning. No letter-boundary rule is applied; add your own
(`(?:^|[^\p{L}])verifier`). Matching is per sentence, so an expression cannot
cross a sentence end, and a bounded gap such as `[^.]{0,40}` stays inside one
sentence.

Accepted subset, checked at load time and again when signals are computed:

- lookahead (`(?=…)`, `(?!…)`), bounded quantifiers (`{0,40}`), classes, groups
  and alternation are accepted;
- **lookbehind (`(?<=…)`, `(?<!…)`) is rejected**, and so are backreferences;
- a group that holds a quantifier, or that contains top-level alternation, and
  is itself repeated without an upper bound (`(a+)+`, `(a|aa)+`) is rejected,
  because it can backtrack catastrophically on a non-matching input;
- a line longer than 512 characters, an invalid expression, or an expression
  that matches the empty string is rejected.

The subset is a guard against obvious catastrophic cases, not a proof that every
accepted pattern runs in linear time. Matching is synchronous and runs on each
sentence, so keep patterns bounded and specific.

#### Regex patterns from a fact

A file with `#! regex-from: <fact>` takes its expression lines from
`projection.facts.<fact>` at runtime instead of from its own body. The fact must
be an array of strings; each entry is validated with the same safe-regex subset
as `#! regex: true` (source entries are not folded; they are tested against the
folded sentence), compiled the same way, and contributes
`form.<stem>`, `form.<stem>.count`, `form.<stem>.together` and `form.<stem>.alone`
like an equivalent static regex file. It composes with `#! ignore-quotes` and
`#! alone`, but cannot contain static pattern lines or combine with
`#! regex: true`.

Validation is fail closed. An invalid entry is a pack-load error naming the fact
and its zero-based entry index when the fact is supplied to `loadPack(dir,
projection)`; the same check runs again when signals are computed. An absent
fact or an empty array contributes no patterns and no error. The file body bytes
still determine the pack digest, so a pack that does not use this directive keeps
its digest and verdicts.

Idiom replacing a lookbehind: put the forbidden context in a second pattern
file and combine the two signals in a structural rule. "`verifier` not preceded
by `ne pas`" becomes `patterns/verify.txt` (`(?:^|[^\p{L}])verifier`) plus
`patterns/negated.txt` (`ne pas verifier`) and the condition
`form.verify` true and `form.negated` false. When both forms can occur in
different sentences of one text, keep each form in its own file and use
`.count`, or accept the sentence-level approximation.

#### Content facts

`facts` stay booleans, numbers and arrays of strings (an array becomes its
length as a signal); a plain string fact is still dropped by `project`. A
signal that depends on the content of a tool result is supplied through
attachments: the caller adds `{ kind: "tool-result", name, text }` to
`projection.attachments` (`text` is bounded by `LIMITS.attachmentChars`), and a
pattern file declares `#! source: attachments:tool-result`. Existing
projections without such a file are unaffected.

### Cases

Every file under `cases` loads as `{ path, bytes }`, where `path` is the
relative POSIX path under the pack directory and `bytes` are the raw file
bytes.

### Loading errors

`loadPack(dir)` returns `{ ok: true, pack, digest }` or
`{ ok: false, errors }`. Validation is strict and collects all errors; it
never returns a half-loaded pack. Declared files that are missing or
unreadable, invalid YAML, missing required fields, paths escaping the pack
directory, and a manifest digest that does not match the computed digest are
all errors. Glob results are sorted by path so loading is deterministic.

## Rules digest recipe: `guardpoint.rules-digest/v1`

The digest covers the set of loaded pack files: the manifest, each loaded rule
file, each loaded pattern file, and each loaded case file.

1. For `manifest.yaml`, take its bytes with every line whose trimmed form
   starts with `digest:` removed. The digest field never enters the
   calculation. Every other file's bytes are used unchanged.
2. For each file, build one line: the relative POSIX path as UTF-8 bytes,
   `0x00`, then the lowercase hex SHA-256 of the file bytes.
3. Sort the lines by byte order of the path (the path bytes before the NUL).
4. Join the sorted lines with a single `0x0A` byte and no trailing newline.
5. The digest is the lowercase hex SHA-256 of the joined bytes.

`rulesDigest(files)` computes the same digest for caller-supplied
`{ path, bytes }` entries.

## Projection and signals

- `project(input)` bounds a projection to `LIMITS` (`textChars`, `sentences`,
  `attachments`, `attachmentChars`, `factKeys`, `factItems`,
  `factStringChars`) without mutating the input. Fields that exceed a limit
  are cut, and `projection.truncated` is a boolean, false when nothing was cut.
- `fold(text)` normalizes NFKD, maps `æ`/`œ`/`ß` to ASCII forms, removes
  combining marks, lowercases, collapses whitespace and trims.
- `splitSentences(text)` splits on `.`, `!`, `?`, `…` and line breaks,
  keeping closing marks with the sentence they end.
- `computeSignals(pack, projection)` projects the input and returns:
  - `form.<file stem>` — true when at least one pattern in that pattern file
    matches a sentence;
  - `form.<file stem>.count` — the number of matching sentences;
  - `form.<file stem>.together` — true when at least one sentence matches two or
    more distinct patterns (distinct lines) of that file. It works for literal
    and regex files; the same pattern matching twice does not count;
  - `form.<file stem>.alone` — true when the file declares `#! alone: <companion>`
    and at least one sentence matches this file but matches no pattern of the
    companion file. Sentences are compared by position in the same source.
  - `form.<file stem>.unlisted` — true when the file declares
    `#! unless-listed: <fact>` and at least one pattern occurrence is not
    covered by the fact's string list. It is false when the file does not match.
  - each fact copied under its own name: booleans and numbers as is, arrays of
    strings as their length.

### Runtime word overlap (`require-words`)

A pattern file with `#! require-words: <fact>` has no pattern lines. At
evaluation time the caller supplies `projection.facts.<fact>` as an array of
strings (for example tool call inputs collected for the turn, or a list of known
names). A sentence matches when its folded words share at least one word with
any folded word from those entries. Words shorter than 3 characters are ignored.
An empty list matches nothing. A missing fact, or a fact that is not an array of
strings, is a load/evaluation error with an explicit message.

This keeps the engine generic: the caller owns how the list is built; the engine
only compares words.

### Runtime contiguous phrases (`require-phrases`)

A pattern file with `#! require-phrases: <fact>` has no pattern lines. The caller
supplies `projection.facts.<fact>` as an array of strings. Each entry is folded,
and entries shorter than 3 characters after folding are ignored; the remaining
entries are split into words on `/[\p{L}\p{N}]+/`. A sentence matches when its
own folded word sequence contains, contiguously and in order, the word sequence
of one entry. A single shared word is not enough, and words in a different order
do not match. An empty list matches nothing.

This is the contiguous counterpart of `require-words` and feeds exactly the same
signals: `form.<stem>`, `form.<stem>.count`, `form.<stem>.alone` (with `#! alone:
<companion>`), and `form.<stem>.together`, which is always `false`. It composes
with `#! ignore-quotes` and `#! source: attachments` the same way. As with
`regex-from`, a supplied fact is validated at load; an absent fact is reported
at evaluation, naming the fact, so `loadPack(dir)` and `guardpoint replay` can
load the pack before case facts are available. Pattern lines in the file, two
different facts in one file, and combinations with the other fact directives are
load errors.

### Per-occurrence allowlist (`unless-listed`)

A pattern file with `#! unless-listed: <fact>` carries static pattern lines or
`#! regex: true` and exposes `form.<stem>.unlisted`. One occurrence is each
matched literal (with the usual letter boundaries) or each matched substring of
a regex, taken from the folded sentence. An occurrence is covered when it equals
an entry of `projection.facts.<fact>` or is contained in an entry as a substring;
both sides are folded. `.unlisted` is `true` when at least one occurrence is not
covered, and `false` when the file does not match at all. An empty list covers
nothing, so every occurrence is unlisted. As with `regex-from`, a supplied fact
is validated at load (type, non-string entries, holes and bounds); an absent
fact is an evaluation error naming it, not a load error, which keeps
`loadPack(dir)` and `guardpoint replay` working with case-supplied facts. A
non-array fact, a sparse or non-string entry, and a non-object
`projection.facts` fail closed. The usual file signals keep their meaning:
`form.<stem>`, `form.<stem>.count`, `form.<stem>.together` and
`form.<stem>.alone`.

The directive cannot be combined with `#! require-words`, `#! require-phrases` or
`#! regex-from`, and a file with no pattern lines is rejected.

### Per-sentence exclusion (`alone`)

A pattern file with `#! alone: <companion>` exposes `form.<stem>.alone`. It is
true when at least one sentence matches this file and matches no pattern of the
companion file (the companion is referenced by file stem, in the same pack).
This expresses "this sentence matches A but not B" and lets a structural rule
ignore a sentence that is neutralized by the companion. The companion must exist
and use the same source selection and quote handling as the file that references
it; mismatches are load errors.

### Migrating a TypeScript form to a pattern file

To move a form out of calling code: put its expressions in a file with
`#! regex: true` (add `#! ignore-quotes: true` to ignore citations), put every
form of the conflict in the **same** file so that `.together` expresses "both in
one sentence", and write the rule as a `when` over `form.<stem>` and
`form.<stem>.together` (for example a rule that faults when the form is present
but two required patterns do not appear in the same sentence). The test
`signals-regex.test.ts` shows a complete two-pattern pack.

Migration note: existing packs need no change. Packs that do not use
`require-words`, `require-phrases`, `unless-listed` or `alone` keep the same
digest and the same verdicts. To adopt the new capabilities, add the directive to
a pattern file and reference the new signals (`form.<stem>`, `form.<stem>.count`,
`form.<stem>.alone`, `form.<stem>.unlisted`) from rules; for `require-words`,
`require-phrases` and `unless-listed`, also supply the named string-array fact in
the projection.

Deliberately outside the engine: lookbehind and backreferences, per-sentence
logic beyond "two distinct patterns together" and "matches this file but no
pattern of one named companion" (for example ordering of two matches, or
multi-companion boolean composition beyond rules), semantic word matching
(stemming, embeddings), a signal over the text of a plain string fact, and any
model call.

## Compilation and evaluation

`compilePack(pack, digest)` produces a `CompiledPack` with `spec` (an AIP-65
`DecisionSpec`), `structural` and `semantic` rules judges, compiled rule
metadata and the digest. Rules whose mode is `off` are not compiled.

`evaluate({ seam, pack, projection, compiled?, turnId?, ledger?, deps? })`
builds the evidence from signals, facts and `projection.truncated`, walks the
AIP-65 ladder (structural, semantic, and an optional model rung when
`deps.resolveJudge("model")` returns a judge), and returns a `GuardVerdict`:

- `disposition` — `pass`, `annotate`, `rewrite`, `hold`, `redirect`, or `block`.
- `ruleId`, `ruleVersion`, `correction`, `excerpt` — the deciding rule and its
  correction and matched sentence excerpt.
- `observed` — `{ ruleId, would }` for a rule in `shadow` mode.
- `abstained` — `{ reason, policy }` for a technical abstention; reasons traced
  by guardpoint are `configuration-error`, `unavailable`, `circuit-open`, and
  `budget-exhausted`.
- `degraded` — `{ from, to }` when the seam cannot carry out the wanted
  disposition.
- `decision` — the full AIP-65 decision trace, including any degradation note.

Behavior by rule family:

- A structural rule decides through its `when` condition and outcome. A
  fault outcome uses the rule's first disposition (or `block`); an `ok`
  outcome passes.
- A semantic rule rewrites when its signal count reaches `fires.min`. A
  partial match (at least one signal, below `min`) is recorded as the
  candidate rule for an abstention.
- A rule's mode applies to its wanted disposition: `enforce` keeps it, `warn`
  annotates, `shadow` passes and records `observed.would`, and `off` removes
  it.
- An undecided choice, including a technical abstention, is held for review,
  or blocked when the seam cannot hold. The most conservative `on_abstain`
  policy among the partial rules is recorded in `abstained.policy` and sets
  `observed.would` for a shadow rule; it does not choose the disposition.

`allowedDisposition(wanted, seam)` degrades a disposition the seam cannot
carry out. `rewrite` and `hold` fall back to `annotate`, and `annotate` falls
back to `pass`, when the corresponding capability is false. A degradation is
recorded in `degraded` and appended to the decision trace.

`createRewriteLedger({ max? })` tracks per-turn rewrites by `turnId` and text
digest. It caps repeats at 2 by default; a rewrite past the ceiling becomes a
hold and the trace records the ceiling.

## Witness contract

```ts
export interface SeamCounters {
  attempts: number
  evaluated: number
  lastVerdictAt?: number
}

export type WitnessStatus = "ok" | "silent" | "observe-only"

export function witnessStatus(
  c: SeamCounters | undefined,
  opts: { silentAfterMs: number; now: number },
): WitnessStatus
```

`witnessStatus` answers whether a guard seam is really counting and evaluating
what passes through it:

- `c` is `undefined` — the seam has no counting site: `observe-only`.
- `c.evaluated === 0` — nothing was evaluated: `silent`, even if a recent
  timestamp is reported.
- `c.lastVerdictAt` is present and `now - c.lastVerdictAt <= silentAfterMs` —
  a recent verdict was evaluated: `ok`.
- The verdict timestamp is older than `silentAfterMs`, or missing: `silent`.

The function is pure: `now` is passed in, and the caller chooses
`silentAfterMs` for its seam.

## Replay and gates

A replay corpus is a directory with one case per `.yaml`, `.yml` or `.json`
file:

```yaml
id: missing-evidence
projection:
  text: Add a helper without running the suite.
  facts:
    tests-passed: false
expected:
  require-evidence: fire
  scope-creep: pass
origin: incident
note: A change that ships without evidence is blocked.
change: intended   # optional: a lifted block or a missed fire on this case is a wanted change
```

`loadCorpus(dir)` validates every case strictly: unknown keys, bad values,
missing required fields and duplicate case ids are errors.

`replay(pack, baseline, corpus, opts)` evaluates the pack on every case with a
seam that can rewrite, hold and annotate (`budgetMs: 3000`). A rule fires when
its match in the verdict has a non-`pass` disposition (`would !== "pass"`),
whatever its mode; a shadow rule is measured as well. Outcome is applied the
same way as in live evaluation: `outcome: ok` produces a `pass` match (an
exemption), so it is not counted as a fire. A rule absent from the verdict
counts as `pass`; rules in mode `off` are ignored.

The report contains:

- `perRule` — per-rule `tp`, `fp`, `tn`, `fn`, `newBlocks`, `liftedBlocks`, and
  `fpRateUpper95`.
- `diffs` — every fire/pass difference between the baseline and the new pack.
- `gates` — `{ ok, failures }`.

With a baseline, a new block is a rule that did not fire on the baseline and
fires now; a lifted block is the opposite. Shadow fires are measured but never
counted as new blocks.

Three gates refuse a replay:

1. A lifted block, or an expected fire that does not fire, on a case not
   marked `change: "intended"`.
2. A new block on a case whose `expected` value for that rule is `pass`.
3. A rule with at least one expected `pass` case whose `fpRateUpper95` is
   above the ceiling.

The false-positive ceiling is `opts.maxFpRateUpper95` when given, else the new
pack's `maxFpRateUpper95` manifest field, else `0.10`.
`wilsonUpper95(successes, trials)` is the upper bound of the 95% Wilson score
interval for `fp / (fp + tn)`; it is `0` without a trial.

## CLI

```sh
guardpoint replay <pack-dir> [--baseline <dir>] [--corpus <dir>] [--max-fp-rate <n>] [--json]
```

The command replays a pack and prints the table, the diffs and the gate
failures. `--corpus` defaults to the pack's `cases` directory. `--max-fp-rate`
overrides the pack's `maxFpRateUpper95` manifest field. `--json` prints the
whole report instead of the table. Exit codes: `0` on success, `1` when a gate
fails, and `2` on a load error.
