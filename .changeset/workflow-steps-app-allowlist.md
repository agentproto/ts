---
"@agentproto/runtime": patch
---

Workflow tool steps: the allow list and the profile of the session that started a run no longer refuse the steps of a workflow an installed app declares (started through `app_call`, `workflow_run_file` or a step of another run). An app's own agent, whose allow list leaves its app's step tools out on purpose, can run its app's workflows again; the step is reported in the daemon log. The deny list, explicit refusals and written rules still refuse such a step, and a starting session that is gone no longer fails the next step of a declared workflow (the refusals it carried still apply). A workflow file the session supplied that no installed app declares, including one written into an app's directory, is still refused by the allow list and the profile.
