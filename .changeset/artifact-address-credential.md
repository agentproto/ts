---
"@agentproto/runtime": patch
---

An HTML, SVG or XML artifact opened as a document at an address that carries `?token=` or `?et=` is shown inside a sandboxed frame, after that parameter is removed from the address. Reads by `fetch` and `<img>` are unchanged.
