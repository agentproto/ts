---
"@agentproto/apps": minor
"@agentproto/runtime": patch
"@agentproto/cli": minor
---

The App Store panel and `agentproto app install <appId>` show everything an install would add before installing it: the apps it requires in install order and where each comes from, what is already installed and what is optional. One confirmation installs exactly that list through `app_install_plan_apply`; if a step fails, the panel and the CLI say what was removed again and which data and state folders were left in place, and which folders of an earlier installation were set aside and are still there (also after a success, when one could not be deleted). `--yes` accepts the list without asking and `--no-dependencies` installs the app alone. An app that adds nothing installs exactly as before. The panel's tool list gains `app_install_plan` and `app_install_plan_apply`.
