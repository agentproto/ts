---
"@agentproto/collect": minor
"@agentproto/collect-cli": patch
---

Add hackernews and reddit connectors to the shipped collect set. `reddit` reads the hot listing of a subreddit through a connected browser session (the listing JSON from the page first, the rendered listing as the fallback, upvote ratio kept when the listing exposes it) and declares its reddit.com session so `collect doctor` reports it. `hackernews` searches the public API and reads each submission's article (in the `web` connector's item shape) and the submitter's karma.
