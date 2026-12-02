---
"@agentproto/runtime": patch
---

`tunnel_create` now refuses a second live tunnel on a hostname that another active tunnel already serves for a different target. Two connectors on one hostname are load balanced by the edge, so about half of the requests (webhook deliveries included) reached the wrong service and failed with 403 or 502. The error names the tunnel in the way.
