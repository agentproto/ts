---
"@agentproto/cli": patch
---

Share code between the CLI's entry points instead of inlining a copy of the runtime into each of them. The published package is about half its previous size (tarball 43.6 MB to 20.9 MB, unpacked 173 MB to 84 MB); commands and public subpaths are unchanged.
