---
"@agentproto/runtime": patch
"@agentproto/skill-pack-agentpush": patch
---

Group the runtime messaging modules (A2A task protocol, inbound ingestion, inter-session message envelope and tools, outbound transmit, delivery supervision and the Telegram channel) into a `messaging/` folder. Pure move, no behaviour change. The agentpush skill mentions the moved transmitter-bindings path.
