---
"@agentproto/sentinel": patch
---

A repo-scope `local-gh` watch no longer announces "CI success" over a failed check suite that never ran a job. A workflow file GitHub cannot parse settles its suite in `failure` (often `startup_failure`) without a single check run, so the verdict — which read the head's check runs only — saw green while GitHub's merge box was red. The verdict now reads the head's settled check suites as well, keeping only the newest run of each workflow (a rerun that passed supersedes the failure it replaced, exactly as for check runs), counts `startup_failure` as a failing conclusion for suites, and names the workflows that failed without a job in the event's `failed` list. A cancelled or still-running suite still is not a failure, and a suite never turns a red head green: only the failure side is read from them.
