---
"@agentproto/runtime": patch
---

Build the runtime without tsup's extra Rollup tree-shaking pass. esbuild already tree-shakes the bundles; the second pass multiplied the JS build's memory use and time for a total size gain of about 3%. Exports and external imports are unchanged.
