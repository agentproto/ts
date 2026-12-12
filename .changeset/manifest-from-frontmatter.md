---
"@agentproto/acp": patch
"@agentproto/action": patch
"@agentproto/agency": patch
"@agentproto/agent": patch
"@agentproto/assembly": patch
"@agentproto/billing": patch
"@agentproto/canvakit": patch
"@agentproto/code": patch
"@agentproto/collection": patch
"@agentproto/company": patch
"@agentproto/design": patch
"@agentproto/extension": patch
"@agentproto/harness": patch
"@agentproto/identity": patch
"@agentproto/intent": patch
"@agentproto/io": patch
"@agentproto/knowledge": patch
"@agentproto/lesson": patch
"@agentproto/manifest": minor
"@agentproto/office": patch
"@agentproto/pack": patch
"@agentproto/persona": patch
"@agentproto/playbook": patch
"@agentproto/policy": patch
"@agentproto/role": patch
"@agentproto/routine": patch
"@agentproto/runner": patch
"@agentproto/sandbox": patch
"@agentproto/secrets": patch
"@agentproto/skill": patch
"@agentproto/storage": patch
"@agentproto/work": patch
"@agentproto/workflow": patch
"@agentproto/workspace": patch
---

New `fromFrontmatter(schema, define)` helper in `@agentproto/manifest` (root export and the dependency-free `@agentproto/manifest/from-frontmatter` subpath). The doctype packages build their handle from a parsed manifest through it instead of repeating `manifest.frontmatter as unknown as <Definition>`, and `scaffold-aip` generates new packages the same way. No runtime change: the helper calls `define(manifest.frontmatter)` exactly as before.
