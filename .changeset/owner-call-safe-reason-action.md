---
"@agentproto/runtime": patch
---

A failed call made from an app's page under the owner's session key now tells the page which surface the person can act on — `action: "sign_in"`, `"choose_account"`, `"choose_model"` or `"daemon_package"` — read from the code its answer gave (`auth_profile_denied`, `auth_source_unresolved`) or from the words of its `<tool>: no <thing>` form, never from its text: an unreadable answer carries no `action` at all, so nothing is ever invented. The journal keeps the same shape it already did (`call_failed:agent_start:refused/…`), and the stable code and generic sentence the page answers with are unchanged.
