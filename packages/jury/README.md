# @agentproto/jury

A jury primitive: a few independent jurors score one subject against criteria.
They score **blind**, then see each other's anonymised scores and reasons, then
debate for a bounded number of rounds. The report gives, per criterion, a score
the remaining jurors agree on, or an explicit disagreement. An average is never
presented as agreement.

The package is pure. It reads no file, opens no socket and starts no session;
each juror is an injected `JurorPort`. The interface is specified in
[`CONTRACT.md`](./CONTRACT.md).

```ts
import { runJury, createMemoryJournal, type JurorPort } from "@agentproto/jury"

const juror: JurorPort = {
  async call({ jurorId, prompt, context, freshSession }) {
    // send `context` first when `freshSession`, then `prompt`; return the text
    return { ok: true, text: await askMyModel(jurorId, freshSession ? context : "", prompt) }
  },
}

const report = await runJury(
  {
    subject: { title: "Draft", parts: [{ id: "body", kind: "text", text: "…" }], sensitivity: "public" },
    criteria: [{ id: "accuracy", label: "Accuracy", scale: { min: 0, max: 5 }, evidence: "quote" }],
    jurors: [{ id: "juror-a" }, { id: "juror-b" }, { id: "juror-c" }],
    protocol: { kind: "deliberation", maxRounds: 2 },
  },
  { juror, journal: createMemoryJournal() }
)
report.status // "consensus" | "partial" | "split" | "incomplete" | "interrupted"
report.final // per criterion: score (or null), agreed, method, range, dissent
```

- Variants: `deliberation`, `vote`, `chair`, `blind-only`; `escalate: "always" | "on-disagreement"`.
- Ballots are validated whole and read tolerantly (code fence, one retry).
- Quotations are checked against the subject; the reveal marks each reason.
- `runRounds` is the generic bounded-rounds loop underneath, with no notion of
  score; its journal has the shape of a conversation log and `resume` replays
  complete rounds.
- A neutral configuration example is in `examples/juries.example.json`.
