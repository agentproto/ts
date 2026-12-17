---
"@agentproto/runtime": patch
---

Harden automatic compaction: fall back to the embedded model catalog when adapter context size is missing/zero; use catalog window for percentage scaling when adapter size is much smaller than the real model window while keeping the adapter cap; add explicit auto-compaction settings (`autoCompactEnabled`, `autoCompactAtPct`, `autoCompactMinPct`) with window-relative defaults (no fixed 150k floor); skip agentproto auto-compaction by default for harnesses that compact natively (claude-code, codex, opencode, antigravity, mistral-vibe) unless explicitly enabled; surface one-time disabled notices/status; and avoid retrying/counting floor compaction when no tokens are freed.
