---
"@agentproto/cli": patch
---

Build the CLI bundle without tsup's extra Rollup tree-shaking pass. esbuild already tree-shakes the bundle; the second pass more than tripled the build's memory use for a size gain under 1%.
