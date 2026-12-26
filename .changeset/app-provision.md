---
"@agentproto/runtime": minor
---

Add `app_provision`: an install the host does on its own initiative no longer re-points an app the user installed from their own folder. If the app is already installed from another folder or another source, its folder, data and record are kept and the result says `kept` with the reason. Checks that refuse (a usage right, a data location) leave everything as it was.
