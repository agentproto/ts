---
schema: agentproto/driver/v1
id: mailtriage-runs-cli
name: Mail Triage runs driver
description: Runs the run.open, run.record, run.undo.record and run.list scripts against the app data directory.
version: 0.3.0
kind: cli
implements:
  - tool: mailtriage.run.open
    version: "*"
    metadata:
      cli:
        argv:
          - scripts/run-open.mjs
          - "${input.source | optional('--source', input.source)}"
          - "${input.run_ref | optional('--run-ref', input.run_ref)}"
        outputFormat: json
  - tool: mailtriage.run.record
    version: "*"
    metadata:
      cli:
        argv:
          - scripts/run-record.mjs
          - "${input.run_id}"
          - "${input.report | json()}"
        outputFormat: json
  - tool: mailtriage.run.undo.record
    version: "*"
    metadata:
      cli:
        argv:
          - scripts/run-undo-record.mjs
          - "${input.run_id}"
          - "${input.families | json()}"
        outputFormat: json
  - tool: mailtriage.run.list
    version: "*"
    metadata:
      cli:
        argv:
          - scripts/runs-list.mjs
          - "${input.from | optional('--from', input.from)}"
          - "${input.to | optional('--to', input.to)}"
          - "${input.family | optional('--family', input.family)}"
          - "${input.failed_only | flag('--failed-only')}"
          - "${input.limit | optional('--limit', input.limit)}"
          - "${input.cursor | optional('--cursor', input.cursor)}"
        outputFormat: json
metadata:
  cli:
    bin: node
    sandbox:
      env:
        pass: [AGENTPROTO_APP_DATA_DIR, PATH]
---

Passes the registered app data directory to the scripts, which keep the
report of every pass in `runs/` and the waiting list in `waiting.json` there
(see the host's bundled-tool data directory contract). Tool inputs reach a
script as arguments; a report travels as one JSON argument.
