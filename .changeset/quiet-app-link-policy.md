---
"@agentproto/app": minor
"@agentproto/cli": patch
"@agentproto/runtime": minor
"@agentproto/reach-telegram": minor
---

Add an optional app manifest link route and host link policy. The policy defaults to disabled. When enabled, Telegram owner access and existing signed-link exchanges follow the app's current route and host overrides. Requests to mint new signed app links, bearer phone links, and external approval console links direct the owner to the paired browser.

Existing signed-link sessions also follow the current policy. An invalid policy temporarily withholds access and is preserved by daemon and extension config writes until the owner corrects it.
