---
"@agentproto/run": minor
"@agentproto/runtime": minor
---

A workflow run keeps the sessions that started it (`WorkflowRun.launchers`, with their proof level and the explicit tool refusals they carried), and each tool step is judged for each of them when it runs. A retry or a resume reads the list written with the run and adds the session that retried; an agent step starts its session with the same refusals; an app tool step whose driver asks for them receives the call token and the session. A run no session started behaves as before.
