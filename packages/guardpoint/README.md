# @agentproto/guardpoint

Rules packs, evaluation, witness and replay for the guardpoint profile.

Guardpoint loads and validates a rules pack, folds a bounded projection into
facts and pattern signals, compiles the pack into an AIP-65 decision spec,
evaluates it with seam-aware dispositions and a rewrite ceiling, reports
whether the guard seam is really counting and evaluating verdicts, and replays
a corpus with refusal gates.

## Installation

```sh
npm install @agentproto/guardpoint
```

## Basic usage

```ts
import { loadPack } from "@agentproto/guardpoint"

const result = await loadPack("./my-pack")
if (result.ok) {
  console.log(result.pack.manifest.id, result.digest)
}
```

The package also ships a `guardpoint` CLI for replaying a corpus against a pack:

```sh
npx guardpoint replay <pack-dir> [--baseline <dir>] [--corpus <dir>]
```

## Loading a pack

```ts
import { loadPack, rulesDigest } from "@agentproto/guardpoint"

const result = await loadPack("/path/to/pack")
if (result.ok) {
  console.log(result.pack.manifest.id, result.digest)
}
```

- `loadPack(dir)` validates a pack directory and returns either
  `{ ok: true, pack, digest }` or `{ ok: false, errors }`. Validation is
  strict and collects all errors; it never returns a half-loaded pack. A pack
  whose manifest declares an expected `digest` is only returned when the
  computed digest matches.
- `rulesDigest(files)` computes the rules digest over pack files given as
  `{ path, bytes }` entries.

## Projection and signals

- `project(input)` bounds a projection to `LIMITS` without mutating the input
  and returns a new object. Fields that exceed a limit are cut, and
  `projection.truncated` is a boolean (`false` when nothing was cut).
- `fold(text)` normalizes NFKD, maps `æ`/`œ`/`ß` to their ASCII forms, removes
  combining marks, lowercases, collapses whitespace and trims.
- `splitSentences(text)` splits text into sentences on `.`, `!`, `?`, `…` and
  line breaks, keeping closing marks with the sentence they end.
- `computeSignals(pack, projection)` projects the input and returns the signals:
  - `form.<file stem>` is `true` when at least one pattern in that pattern file
    matches a sentence;
  - `form.<file stem>.count` is the number of matching sentences;
  - `form.<file stem>.together` is `true` when at least one sentence matches two
    or more distinct patterns of that file (always `false` for a `require-words`
    or `require-phrases` file);
  - `form.<file stem>.alone` is `true` when the file declares
    `#! alone: <companion>` and a sentence matches this file but no pattern of
    the companion file (the companion must exist and use the same source and
    quote-handling settings);
  - `form.<file stem>.unlisted` is `true` when the file declares
    `#! unless-listed: <fact>` and at least one pattern occurrence is not covered
    by the named string-array fact (false when the file does not match);
  - each fact is copied under its name: a boolean or number as is, and an array
    of strings becomes its length.
- `LIMITS` holds the projection bounds: `textChars`, `sentences`,
  `attachments`, `attachmentChars`, `factKeys`, `factItems` and
  `factStringChars`.

`#! require-phrases: <fact>` is the contiguous counterpart of `require-words`:
each fact entry is folded and split into words, and a sentence matches when its
own folded words contain that sequence in order. Entries shorter than 3
characters after folding are ignored. It feeds the same signals as
`require-words`, including `.alone`, and keeps `.together` false.

`#! unless-listed: <fact>` applies to a file with static patterns or
`#! regex: true`. An occurrence is a matched literal or regex substring in the
folded sentence; it is covered when it equals a fact entry or is contained in
one. `.unlisted` is true when at least one occurrence is not covered. An empty
list covers nothing. The directive cannot be combined with `require-words`,
`require-phrases` or `regex-from`.

For both directives, a supplied fact is validated at load like `regex-from`, but
an absent fact is an evaluation error naming it, not a load error, so
`loadPack(dir)` and `guardpoint replay` work with facts supplied per case.

## Compilation and evaluation

- `compilePack(pack, digest)` compiles a loaded pack into an AIP-65 decision
  spec with a structural and a semantic rules judge (`compiled.spec`,
  `compiled.structural`, `compiled.semantic`, `compiled.rules`). Rules in mode
  `off` are not compiled.
- `evaluate({ seam, pack, projection, ... })` runs the compiled pack against a
  projection and returns a `GuardVerdict` (disposition, deciding rule,
  correction, excerpt, shadow observation, abstention policy, degradation and
  the decision trace).
  An undecided choice is held for review, or blocked when the seam
  cannot hold. Rule observations and abstention policies remain in the
  verdict for diagnosis. These include misconfigured or unavailable judges.
- `allowedDisposition(wanted, seam)` degrades a disposition the seam cannot
  carry out (`rewrite`/`hold` → `annotate` → `pass`). A degradation is
  returned as `degraded: { from, to }` and appended to the decision trace.
- `createRewriteLedger()` tracks per-turn rewrites and caps repeats (2 by
  default). Set `createRewriteLedger({ max })` to change the ceiling. A
  negative ceiling disables the cap.

## Witness

`witnessStatus` answers whether a guard seam is actually counting and
evaluating what passes through it.

```ts
import { witnessStatus, type SeamCounters } from "@agentproto/guardpoint"

const counters: SeamCounters = { attempts: 4, evaluated: 3, lastVerdictAt: now - 1_000 }
const status = witnessStatus(counters, { silentAfterMs: 5_000, now })
```

- `SeamCounters` holds `attempts`, `evaluated` and an optional `lastVerdictAt`
  (epoch milliseconds).
- `WitnessStatus` is `"ok" | "silent" | "observe-only"`.
- `witnessStatus(c, { silentAfterMs, now })`:
  - `undefined` counters mean the seam has no counting site → `"observe-only"`;
  - `evaluated === 0` → `"silent"`, even if a recent verdict is reported;
  - a `lastVerdictAt` no older than `silentAfterMs` → `"ok"`;
  - a `lastVerdictAt` older than `silentAfterMs`, or missing → `"silent"`.

## Replay

A corpus is a directory with one case per YAML or JSON file:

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

- `loadCorpus(dir)` loads and validates every `.yaml`, `.yml` and `.json` file
  under the directory. Validation is strict: an unknown key, a bad value, a
  missing required field or a duplicate case id is an error.
- `replay(pack, baseline, corpus, opts)` evaluates the pack on every case with
  a seam that can rewrite, hold and annotate (`budgetMs: 3000`). A rule fires
  when the verdict names it and the disposition is not `pass`; a shadow rule's
  observed `pass` also counts as fire. A rule absent from the verdict counts as
  `pass`. Rules in mode `off` are ignored.
- The report holds `perRule` (`tp`, `fp`, `tn`, `fn`, `newBlocks`,
  `liftedBlocks`, `fpRateUpper95`), the `diffs` between the baseline and the new
  pack, and the gates. With a baseline, a new block is a rule that did not fire
  on the baseline and fires now; a lifted block is the opposite. Shadow fires
  are measured but never counted as new blocks.
- Gates, each refused when it fails: a lifted block or an expected fire that does
  not fire, on a case not marked `change: "intended"`; a new block on a case whose `expected` value for that
  rule is `pass`; and a rule with at least one expected `pass` case whose
  `fpRateUpper95` is above the ceiling. The ceiling is the `maxFpRateUpper95`
  option when given, else the new pack's `maxFpRateUpper95` manifest field,
  else `0.10`.
- `wilsonUpper95(successes, trials)` is the upper bound of the 95% Wilson score
  interval for `fp / (fp + tn)`; it is `0` without a trial.

The CLI replays a pack and prints the table, the diffs and the gate failures:

```sh
guardpoint replay <pack-dir> [--baseline <dir>] [--corpus <dir>] [--max-fp-rate <n>] [--json]
```

`--corpus` defaults to the pack's `cases` directory. The exit code is `1` when
a gate fails, `2` on a load error and `0` otherwise. `--json` prints the whole
report instead of the table. `--max-fp-rate` overrides the pack's
`maxFpRateUpper95` manifest field, which otherwise sets the ceiling (default
`0.10`).

## Pack format (v1)

A pack is a directory:

- `manifest.yaml`: required `id` (kebab-case), `version` (strict semver
  `MAJOR.MINOR.PATCH`), and `rules` (array of relative file paths or globs such
  as `./rules/*.yaml`). Optional `seam` (string), `question` (object), `budget`
  (object with optional numeric `maxLatencyMs`), `maxFpRateUpper95` (number
  between 0 and 1, the replay ceiling for the 95% upper bound of a rule's
  false-positive rate), `modes` (object mapping a rule id to
  `off`, `shadow`, `warn`, or `enforce`), `patterns` (relative directory
  path), `cases` (relative directory path), and `digest` (expected digest,
  checked after loading). Any other manifest key is an error. Paths must stay
  inside the pack directory.
- Each rule file is YAML with required `id`, `version` (strict semver), and
  `family` (`structural` or `semantic`). A structural rule MUST carry `when`,
  an AIP-65 decision condition (`allOf`, `anyOf`, `not`, or a field comparison
  with `eq`, `neq`, `gte`, `lte`, `lt`, `gt`, `contains`) over the signals,
  copied facts or `projection.truncated`. Its optional `outcome` is `fault`
  (default) or `ok`. A semantic rule has no `when`: it fires when at least
  `fires.min` of its `fires.signals` are true. Other optional fields:
  `fires` (object with integer `min >= 1` and string array `signals`),
  `dispositions` (array of `pass`, `annotate`, `rewrite`, `hold`, `redirect`,
  `block`), `on_abstain` (recorded policy for technical failures, `pass-counted`, `escalate`, `hold`), and `correction`
  (string). Unknown keys, unknown outcomes, malformed conditions and duplicate
  rule ids are errors.
- Each file under `patterns` is a text file with one pattern per line; blank
  lines and lines starting with `#` are ignored, except `#!` directive lines. It
  loads as `{ name: <file stem>, patterns: string[], directives: string[] }`.
  Directives must appear before the first pattern. Supported directives:
  `#! ignore-quotes: true` (remove quoted spans and lines starting with `>`),
  `#! regex: true` (each line is a regular expression in the accepted safe
  subset), `#! regex-from: <fact>` (take the regex lines from an array-of-strings
  fact supplied in the projection, using the same safe subset), `#! source: attachments[:kind]` (match attachment text instead of the
  message text), `#! require-words: <fact>` (match when a sentence shares a word
  with an array-of-strings fact supplied in the projection),
  `#! require-phrases: <fact>` (match when a sentence contains, contiguously and
  in order, the word sequence of one fact entry), `#! unless-listed: <fact>`
  (expose `form.<stem>.unlisted` when a pattern occurrence is not covered by the
  fact's string list), and `#! alone: <companion>` (expose `form.<stem>.alone`
  when a sentence matches this file but not the named companion file). Unknown
  or misplaced directives are load errors.
- Every file under `cases` loads as `{ path, bytes }`, where `path` is relative
  to the pack directory in POSIX form and `bytes` are the raw file bytes.

Declared rule files that do not exist or cannot be read, invalid YAML, missing
required fields, and paths escaping the pack directory are reported in
`errors`. Glob results are sorted by path so loading is deterministic.

## Digest recipe: `guardpoint.rules-digest/v1`

The input is the set of loaded pack files: the manifest, each loaded rule file,
each loaded pattern file, and each loaded case file.

1. For the manifest (`manifest.yaml`), take its bytes with every line whose
   trimmed form starts with `digest:` removed. The digest field never enters
   the calculation. Use every other file's bytes unchanged.
2. For each file, build one line: the relative POSIX path as UTF-8 bytes,
   `0x00`, then the lowercase hex SHA-256 of the file bytes.
3. Sort the lines by byte order of the path (the path bytes before the NUL).
4. Join the sorted lines with a single `0x0A` byte and no trailing newline.
5. The digest is the lowercase hex SHA-256 of the joined bytes.
