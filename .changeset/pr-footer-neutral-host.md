---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

The PR provenance footer no longer writes the machine's hostname, on any of its three paths (the daemon stamp, the `gh` shim and the `hook pr-stamp` hook). The host label is `local` by default and can be set with the `AGENTPROTO_PR_FOOTER_HOST` environment variable, which the daemon also forwards to the sessions it spawns.
