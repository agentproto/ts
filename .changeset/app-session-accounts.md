---
"@agentproto/runtime": minor
---

A session of an app can no longer change the user's accounts (`auth_profile_create`, `auth_profile_delete`, `auth_profile_import`, `auth_profile_update`, `auth_profile_set_enabled`, `auth_profile_set_models`, `auth_profile_refresh_models`) nor the posture of a session (`agent_set_posture`). It changes the model and the effort (`agent_set_model`, `agent_set_effort`) of its app's sessions only. The page of an app still calls the tools its `ui.tools` lists, and sessions that belong to no app are unchanged.
