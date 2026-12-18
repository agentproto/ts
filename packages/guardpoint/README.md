# @agentproto/guardpoint

Rules-pack loader and digest for the guardpoint profile.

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
  `family` (`structural` or `semantic`). Optional fields: `fires` (object with
  integer `min >= 1` and string array `signals`), `dispositions` (array of
  `pass`, `annotate`, `rewrite`, `hold`, `redirect`, `block`), `on_abstain`
  (`pass-counted`, `escalate`, `hold`), and `correction` (string). Unknown keys
  and duplicate rule ids are errors.
- Each file under `patterns` is a text file with one pattern per line; blank
  lines and lines starting with `#` are ignored. It loads as
  `{ name: <file stem>, patterns: string[] }`.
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
