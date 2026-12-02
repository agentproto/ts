---
"@agentproto/runtime": minor
"@agentproto/workflow-runtime": minor
---

Pass the app data dir to app services, sessions and workflow steps (AIP-53 data plan). Every child the daemon starts for an installed app now receives its RESOLVED data dir as AGENTPROTO_APP_DATA_DIR, the same path the app_data_* tools resolve against: service processes (keep-alive and on-demand, stamped beside the identity vars so the ambient env can never shadow it), app_run sessions (env plus a descriptor meta key so restarts and continue-fresh re-assert it), an app-owned workflow's agent-step sessions, and its tool steps, which dispatch with the dir as the driver's hostEnv (a CLI driver delivers it when its sandbox.env.pass declares the name).
