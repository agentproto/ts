---
"create-agentproto-app": patch
---

The `react-ts` dashboard now shows the agent's reply when the page is served by the daemon. There, the answer of an app tool arrives wrapped twice and the client opens only the outer layer, so the run was started but the page never found its session. The dashboard opens the inner layer itself.
