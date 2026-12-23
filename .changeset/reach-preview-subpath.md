---
"@agentproto/reach": minor
---

New browser-safe sub-path `@agentproto/reach/preview`: the approval preview parser (`reachContentFromPreview`, `isBareFileName`, `attachmentNameOf`) on its own, with no `node:` import, so a web UI can read a preview with the same rules as every channel. The main entry is unchanged.
