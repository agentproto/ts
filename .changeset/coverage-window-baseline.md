---
"@agentproto/runtime": patch
---

A usage window's text coverage no longer counts a session's whole lifetime when its pre-window baseline was written before `textTokens` existed. The bucket's visible-output count is now taken per snapshot — the recorded `textTokens` when the writer stored it, otherwise that snapshot's own `tokensOut` / `reasoningTokens` / `outputIncludesReasoning` — and only then subtracted, so a baseline from before the field still contributes the right denominator instead of reading as 0. A record that carries neither the written count nor a declared split contributes no denominator, so coverage stays unmeasured rather than guessed. Rates and spend figures were never affected: they divide their own wall and token deltas.
