---
"@agentproto/runtime": patch
---

A sandboxed session's relay now starts a turn at the record that opens the
turn its own prompt started, instead of at whatever the box's transcript holds
past the cursor. The box can hold a whole turn no host turn ever read (a typed
message it ran on its own, a turn whose relay an interrupt cut), and the next
prompt replayed it: `agent_prompt` answered `delivered`, then the host turn
closed ~1s later on that older turn's `turn-end`, reporting the older turn's
thoughts and tool calls as the prompt's answer while the prompt's real turn ran
on inside the box and was consumed by the turn after it. The relay skips those
records (its `turn-end` included) and waits for its own turn; a stream that
begins mid-turn, with no prompt record to identify it by, still relays as
before.

Identifying that turn is strict on purpose: a prompt shorter than 24 characters
matches only by equality (plain or envelope-escaped), and containment — the path
that covers a fused batch embedding the ask inside a composed header — needs
BOTH sides to carry at least that much text, so a one-word prompt ("go") can
never latch onto a stale turn that merely contains it, nor onto a short stale
prompt the new one happens to contain. A turn-start record that carries no text
at all is no longer taken as the prompt's turn either: it identifies nothing
about which turn it opens, and taking it is the same stale replay. A box that
writes such a record loses that turn's relay instead — the turn relays nothing
and is retried, which beats answering with another turn's work.
