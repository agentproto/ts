---
"@agentproto/manifest": minor
"@agentproto/app": patch
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

Parse front matter as YAML only. `@agentproto/manifest/front-matter` is now the one reader and writer of front matter: a header in another language is refused with an error. `@agentproto/app`, `@agentproto/runtime` and `@agentproto/cli` use it instead of calling the parser directly.
