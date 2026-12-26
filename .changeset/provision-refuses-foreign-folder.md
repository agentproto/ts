---
"@agentproto/runtime": patch
---

`app_provision` refuses a folder that belongs to something else: a catalog package is no longer swapped into an existing folder that no installed app occupies unless its `APP.md` names the same app and no data of the app lies inside it. The error names the folder, which is left untouched. An app installed in its own folder is updated as before, and `app_install` is unchanged.
