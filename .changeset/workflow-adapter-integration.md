---
"@agentproto/workflow-mastra": patch
"@agentproto/workflow-ai-sdk": patch
---

Add a cross-adapter integration test that drives one shared reference workflow (tool, agent, approval, suspend, gate, pipeline) through each projection with deterministic fakes, and document the exact cases each adapter refuses with its named `WorkflowProjectionError`. Add a user guide explaining when to use the default `workflow-runtime` engine, the Mastra projection, or the AI SDK projection. No production path changes; the default engine stays `workflow-runtime`.
