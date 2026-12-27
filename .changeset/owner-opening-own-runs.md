---
"@agentproto/runtime": minor
---

Owner opening from a messaging client, third part (AIP-53): the owner's session key may read one run or one session of the app it was issued for (`app_status`, `workflow_status`, `workflow_artifact_get`, `agent_output`, `app_session_events`, `session_artifact_list`), only when the host's own record ties it to that app. `workflow_artifact_get` now refuses, for every caller, an artifact whose real path leaves the run's workspace.
