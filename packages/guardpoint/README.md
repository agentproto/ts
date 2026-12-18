# @agentproto/guardpoint

Rules-pack loading, compilation, and evaluation for the guardpoint profile.

## API

```ts
import { loadPack, rulesDigest } from "@agentproto/guardpoint"

const result = await loadPack("/path/to/pack")
if (result.ok) {
  console.log(result.pack.manifest.id, result.digest)
}
```

- `loadPack(dir)` validates a pack directory and returns either
  `{ ok: true, pack, digest }` or `{ ok: false, errors }`. Validation is
  strict and collects all errors; it never returns a half-loaded pack.
- `rulesDigest(files)` computes the rules digest over pack files given as
  `{ path, bytes }` entries.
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
  - each fact is copied under its name: a boolean or number as is, and an array
    of strings becomes its length.
- `LIMITS` holds the projection bounds: `textChars`, `sentences`,
  `attachments`, `attachmentChars`, `factKeys`, `factItems` and
  `factStringChars`.
- `compilePack(pack, digest)` compiles a loaded pack into an AIP-65 decision
  spec with a structural and a semantic rules judge (`compiled.spec`,
  `compiled.structural`, `compiled.semantic`, `compiled.rules`).
- `evaluate({ seam, pack, projection, ... })` runs the compiled pack against a
  projection and returns a `GuardVerdict` (disposition, deciding rule,
  correction, excerpt, shadow observation, abstention policy, degradation and
  the decision trace).
  An undecided choice is held for review, or blocked when the seam
  cannot hold. Rule observations and abstention policies remain in the
  verdict for diagnosis. These include misconfigured or unavailable judges.
- `allowedDisposition(wanted, seam)` degrades a disposition the seam cannot
  carry out (`rewrite`/`hold` → `annotate` → `pass`).
- `createRewriteLedger()` tracks per-turn rewrites and caps repeats (2 by
  default). Set `createRewriteLedger({ max })` to change the ceiling. A
  negative ceiling disables the cap.

## Pack format (v1)

A pack is a directory:

- `manifest.yaml`: required `id` (kebab-case), `version` (strict semver
  `MAJOR.MINOR.PATCH`), and `rules` (array of relative file paths or globs such
  as `./rules/*.yaml`). Optional `seam` (string), `question` (object), `budget`
  (object with optional numeric `maxLatencyMs`), `modes` (object mapping a rule
  id or group name to `off`, `shadow`, `warn`, or `enforce`), `patterns`
  (relative directory path), `cases` (relative directory path), and `digest`
  (expected digest, checked after loading). Any other manifest key is an error.
  Paths must stay inside the pack directory.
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
  The only directive is `#! ignore-quotes: true`, which must appear before the
  first pattern; it removes quoted spans (`«…»`, `“…”`, `"…"`, replaced by a
  space) and lines starting with `>` before matching. Unknown or misplaced
  directives are load errors.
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
