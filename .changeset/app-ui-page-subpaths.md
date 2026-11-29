---
"@agentproto/runtime": minor
---

Serve an installed app's UI page at bounded sub-paths of `/apps/<id>/ui`. An app that renders several views from one page and reads its own location can now be opened at `/apps/<id>/ui/<a>/<b>/...` (at most 4 segments of `[A-Za-z0-9._-]{1,64}`; `.`/`..`, percent-escapes, `assets`, `tool-call`, `external-blob`, `manifest*`, `icon*` and `ui` segments are refused). A sub-path answers with the same page, headers and access control as `/ui`, and the same static-shell exemption from the tunnel bearer (GET only). The injected bridge pins its `tool-call` URL to the app's own route on sub-paths; `/ui` and `/ui/` are unchanged byte for byte.
