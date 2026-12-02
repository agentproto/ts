---
"@agentproto/runtime": minor
"@agentproto/sentinel": minor
---

Wire delivery supervision into the daemon, off by default (`daemon.deliverySupervision.enabled`, since a check makes real GitHub calls): a periodic check of each push feed, ingress alerts routed to a configurable session (`daemon.deliverySupervision.alertSessionId`) or kept as events, and the feed states and failure rates exposed in `daemon_health` / `GET /health` (`ingress`) and `sentinel_list` (`feeds`).
