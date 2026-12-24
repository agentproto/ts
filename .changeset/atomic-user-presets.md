---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

The user presets file is now replaced atomically, so a reader never sees it empty or half written while a spawn stamps `lastUsedAt` or a save runs. Saves, deletes and `lastUsedAt` stamps run one after another inside the process. A presets file that exists but cannot be read or parsed is no longer overwritten: `saveUserPreset` and `deleteUserPreset` throw the new `UserPresetsFileError` (naming the file and what to do), `touchUserPreset` does nothing, and plain reads still return an empty list. `DELETE /user-presets/:id` and `agentproto preset delete` now report that error instead of failing silently.
