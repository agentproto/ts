---
"@agentproto/runtime": minor
---

A session of an app can no longer change the user's accounts (`auth_profile_create`, `auth_profile_delete`, `auth_profile_import`, `auth_profile_update`, `auth_profile_set_enabled`, `auth_profile_set_models`, `auth_profile_refresh_models`) nor the posture of a session (`agent_set_posture`), nor the presets the user's sessions start with (`user_preset_save`, `user_preset_delete`, `harness_preset_create`, `harness_preset_delete`, `harness_preset_set_default`). To `agent_start` and `session_restart` it may only give the postures `plan` and `read-only`, which restrict; any other `posture` or `mode` is refused, and so is the option `dangerously_skip_permissions` when it is on. A posture or an option that comes from a saved preset follows the same rule. It changes the model and the effort (`agent_set_model`, `agent_set_effort`) of its app's sessions only. The page of an app still calls the tools its `ui.tools` lists, and sessions that belong to no app are unchanged.

The shims and the settings of the command guard stay readable for these sessions when their directory in the daemon's directory is itself a link to another disk. Links are followed for the daemon's directory and its direct entries, not deeper.
