---
schema: agentproto/driver/v1
id: mailtriage-rules-get-cli
name: Mail Triage rules driver
description: Runs scripts/rules-get.mjs against the app data directory.
version: 0.3.0
kind: cli
implements:
  - tool: mailtriage.rules.get
    version: "*"
    metadata:
      cli:
        argv: ["scripts/rules-get.mjs"]
        outputFormat: json
metadata:
  cli:
    bin: node
    sandbox:
      env:
        pass: [AGENTPROTO_APP_DATA_DIR, PATH]
---

Passes the registered app data directory to the script, which reads the
rules and settings from there (see the host's bundled-tool data directory
contract).
