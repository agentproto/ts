---
"@agentproto/runtime": minor
---

User spawn presets accept two optional fields, `note` (free text) and `notedAt` (ISO 8601 date or datetime). `user_preset_save` takes them and `user_preset_list` returns them. Saving replaces the whole preset, so re-saving without `note` removes it.
