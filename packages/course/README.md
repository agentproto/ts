# @agentproto/course

Format and checks for guided courses. A course is a folder; this package loads it, runs the programmatic
controls, enforces the write-it-yourself guards, replays the authored example answers and ships the
`course validate` command. It uses no model and no network: the judge is an injected `Judge` interface, and
this package contains no judge.

```
my-course/
  COURSE.md                 header + the agent's standing instructions
  etapes/NN-<slug>.mdx      one step: header + safe MDX body
  blocks/                   files handed to the learner
  exemple/                  reference data and expected values (never sent to a learner)
  exemples-reponses/<id>.yaml   example answers, replayed by `course validate`
```

```sh
course validate path/to/my-course            # exit 0 when the course has no error
course validate path/to/my-course --json     # report for CI
course validate path/to/my-course --judge ./judge.mjs --require-judge
```

```ts
import { loadCourse, evaluateControls, validateCourse } from "@agentproto/course"

const course = loadCourse("path/to/my-course") // nothing in the folder is executed
const report = await validateCourse("path/to/my-course")
```

## What it checks

- **Header and step schemas** (strict: unknown keys are refused), unique ids and `NN-` orders, file size limits,
  paths that stay inside the folder.
- **Step body**: only `Prompt`, `Field`, `Cards`, `Choice`, `Hint`, `Block` and `EngineOnly`; no `import`,
  `export`, `{…}` expression or raw HTML. The body is compiled to a plain tree; it is never run.
- **Authoring rules** R1 to R8 (empty frame, post-write instruction, drawings, hints and example answers for
  blocking controls, instruction for agent-led steps, existing files, usable block schemas, `control.input`
  naming a required write) and a check that no expected value, rubric or locked instruction would reach a card.
- **Controls**: `choice`, `cards`, `number` (tolerance), `prediction` (frozen before, compared after),
  `state-code` (format `CSC1`), `declare`, `human`. A `judge` control reads the latest accepted text of its
  `input` write and calls the injected `Judge`; a failure, a timeout or a citation that is not in the text gives
  `declared`.
- **Write guards**: minimum length, not the empty frame, not an example answer, not a copy of the agent's message.
- **Example answers**: every case is replayed against the real controls; a `good` that is refused or a `bad`
  that passes is an error. Judge steps use the injected judge, else each case's `judge_fixture`, else are skipped.

`examples/bill-split/` is a small generic course used by the tests.

## Step codes

`encodeStateCode` / `decodeStateCode` implement `CSC1.<base64url JSON>.<crc32>`. `STATE_CODE_SNIPPET` is a
dependency-free browser function with the same output, for blocks that emit codes. A code catches copy errors; it
is not proof of authenticity.

Not in this package yet: the state machine, MCP tool definitions, storage, project export and the judge.
