---
"@agentproto/runtime": patch
---

A failed call made from an app's page under the owner's session key now tells the page which surface the person can act on — `action: "sign_in"`, `"choose_account"`, `"choose_model"` or `"daemon_package"` — one of exactly four, read from the whole words of the same shape (the code it gave, or its `<tool>: no <thing>` form) and never from its text. An answer that cannot be read as either carries no `action`, so nothing is invented, and it keeps the journal's `call_failed:tool_error`. The page's `message` and the bridge's small notice say that surface's own sentence, in the page's language, instead of the one every failure shared; the stable code is unchanged, and no tool text crosses.
