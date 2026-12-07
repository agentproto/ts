# @agentproto/conversation

Ordered speech between agents, on one journal. Two schedulers:

- `runRounds` — simultaneous rounds (moved here from `@agentproto/jury`, which re-exports it).
- `runTurns` / `createConversation` — speaking turns on a shared thread: `alternate`, a fixed list of ids, or `floor` (one speaker at a time, chosen by an injected rule). Stops on an end marker, a turn ceiling, a spend ceiling or timeouts; reports the thread, cost per participant, participants that left (with their class) and the stop reason; resumes from its journal.

The package is pure: it reads no file, opens no socket and starts no session. The participant (`ParticipantPort`) and the journal (`JournalPort`) are injected. The interface is specified in [`CONTRACT.md`](./CONTRACT.md).

```ts
import { createMemoryJournal, runTurns, type ParticipantPort } from "@agentproto/conversation"

const port: ParticipantPort = {
  async call({ participantId, prompt, context, freshSession }) {
    // send `context` first when `freshSession`, then `prompt`; return the text
    return { ok: true, text: await askMyModel(participantId, freshSession ? context : "", prompt) }
  },
}

const report = await runTurns(
  {
    participants: [
      { id: "participant-a", instructions: "You argue for.", context: "Invented case." },
      { id: "participant-b", instructions: "You argue against. Write DONE when convinced.", context: "Invented case." },
    ],
    order: "alternate",
    stop: { maxTurns: 8, endMarker: "DONE", turnTimeoutMs: 120_000, totalTimeoutMs: 900_000 },
    subject: { title: "Four-day week", sensitivity: "public" },
  },
  { port, journal: createMemoryJournal() }
)
report.stopReason // "end-marker" | "max-turns" | "max-spend" | …
```
