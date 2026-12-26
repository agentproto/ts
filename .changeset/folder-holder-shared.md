---
"@agentproto/runtime": patch
---

Internal refactor, no behavior change: `app_provision` and `app_install_plan_apply` share one function to find the installed app that holds the folder a package would be installed into.
