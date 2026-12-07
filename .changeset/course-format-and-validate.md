---
"@agentproto/course": minor
---

New package: guided course format. Loads a course folder (strict COURSE.md and step headers, safe MDX body kept raw, nothing executed), runs the programmatic controls (choice, cards, number with tolerance, prediction frozen before and compared after, step state code `CSC1`), enforces the write-it-yourself guards, declares the `judge`, `declare` and `human` control types with an injected `Judge` interface (no judge is included), replays the authored example answers and ships the `course validate` command with a small generic example course.
