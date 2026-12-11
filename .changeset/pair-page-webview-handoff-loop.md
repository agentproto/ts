---
"@agentproto/pair-page": patch
---

The status page no longer repeats "Connected… Opening the Control Center…" for good in a webview that does not route the hand-off navigation through the pairing worker (Telegram's in-app browser). A hand-off that lands back on the status page within 20 s is not repeated: the page says the pairing works but the page did not open, and offers the link and the system browser.
