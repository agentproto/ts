---
"@agentproto/sentinel": minor
---

Delivery supervision for push feeds (AIP-60 feeds, AIP-76 alerts). The GitHub webhook provider now reads the hook's delivery history page by page (`deliveryHealth`), asks GitHub to redeliver (`redeliver`) and sends a ping (`ping`). `createDeliverySupervisor` crosses that history with the inbound journal (received, failed, absent, unknown outside the journal window), redelivers every failure and absence within a bounded budget (20 per check, 100 per hour per hook), tracks the failure rate before and after redelivery, and runs the feed state machine with hysteresis (healthy, suspect, degraded, recovering). Daemon-internal failures are redelivered without alert and only alert past their own threshold. Sources with no delivery history use a declared `expectedCadenceMs` as a silence detector, or stay `unverified`. Alerts (`ingress.degraded`, `ingress.recovered`, `ingress.ownership_lost`, `ingress.internal_errors`) go through a configurable route.
