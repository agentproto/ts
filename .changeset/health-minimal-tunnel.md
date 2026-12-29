---
"@agentproto/runtime": patch
---

`GET /health` now returns only `status` and `version` to a request that is not proven local and carries no valid token (for example one arriving through the public tunnel). The full detail (workspace path, `PATH`, `pid`, instance id, and the rest) stays available to loopback requests and to requests authenticated with the daemon token.
