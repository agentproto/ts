---
"@agentproto/runtime": minor
---

New `@agentproto/runtime/tool-docs` subpath: the format of a tool family doc (pure data, typed on `DaemonToolName`), the first family doc (`desktop`, the four `desktop_conversation_*` tools) and `LEGACY_UNDOCUMENTED_TOOLS`, the list of the other tools that have no doc yet. A test checks that every tool is documented or listed (never both), that every example passes the real zod schema with none of its keys silently stripped, that no deprecated field is used, and that CLI verbs and length bounds hold.
