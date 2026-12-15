---
"@agentproto/doctype": minor
"@agentproto/routine": minor
"@agentproto/agent": patch
"@agentproto/role": patch
"@agentproto/skill": patch
"@agentproto/company": patch
"@agentproto/operator": patch
---

Add the shared manifest serializer (`stringifyManifest`) and frontmatter projector (`canonicalFrontmatter`) to `@agentproto/doctype`, rebuild the agent/role/skill renderers on them, and add `renderRoutineMd` so `routine` renders its body through the same normalization as the other doctypes.
