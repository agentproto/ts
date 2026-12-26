---
"@agentproto/runtime": minor
---

Add `app_install_plan_apply`: installs exactly the plan an `app_install_plan` call returned (its `planToken`, single use, valid 5 minutes). Steps run in order through the same install functions as `app_install`; if one fails, the apps that call installed are removed again in reverse order and the error names the failing step. `app_install_plan` now returns the token for an installable plan. `app_uninstall` is unchanged; its body moves to `removeInstalledApp`.
