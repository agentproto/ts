---
schema: agentproto/driver/v1
id: mailtriage-settings-set-cli
name: Mail Triage settings driver
description: Runs the settings.set script against the app data directory.
version: 0.3.0
kind: cli
implements:
  - tool: mailtriage.settings.set
    version: "*"
    metadata:
      cli:
        argv:
          - scripts/settings-set.mjs
          - "${input.patch | json()}"
        outputFormat: json
metadata:
  cli:
    bin: node
    sandbox:
      env:
        pass: [AGENTPROTO_APP_DATA_DIR, PATH]
---

Passes the registered app data directory to the script, which rewrites
`settings.json` there. The patch travels as one JSON argument.
