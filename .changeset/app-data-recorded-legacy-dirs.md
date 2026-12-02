---
"@agentproto/runtime": minor
---

Serve an app whose recorded `dataDir` / `stateDir` lies outside every plan-managed root without requiring a root marker, so an install that predates the AIP-53 data plan (`app_install --data-dir` outside the plan, or a pre-plan location) keeps working instead of being refused `APP_DATA_UNAVAILABLE`. The exemption stays narrow: a recorded dir under the effective plan root, a configured `apps.dataDirs.<appId>` entry, a recorded root id, or a foreign/unreadable app marker keeps its existing refusal.
