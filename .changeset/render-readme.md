---
"@agentproto/runtime": patch
---

Document `page_render` in the runtime README: when to call it instead of the
browser relay (a file is wanted, or the session sandboxes its own commands and
a launch would abort), what it refuses with a named code, and what to do when
the host has no headless shell installed — say so and stop, rather than
falling back to the launch the sandbox refuses.
