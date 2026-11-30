---
"@agentproto/cli": minor
"@agentproto/skill-pack-agentproto": minor
---

`agentproto pack build` accepts `--manifest <path>` to build from a manifest other than `<dir>/manifest.json` (its `sourceDir` resolves against the manifest's own directory); without it nothing changes. `skill-pack-agentproto` now stages `dist/gen/` before the pack build: tool family markers in a skill are replaced by the generated tool reference, a generated `ap-tool-index` skill lists every family, and the master card's tool count and skills table are generated. `ap-desktop` takes its tool reference from the generated block.
