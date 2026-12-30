---
"@agentproto/runtime": minor
---

The owner launcher takes the value of the host's own button: `POST /owner-launcher/exchange` accepts `button`, made for the launcher's app, and the apps started from that grant count as opened from the button, so a session can be opened from there. Without a value nothing changes; a value that is not valid is refused (`button_invalid`) and leaves the proof unused.
