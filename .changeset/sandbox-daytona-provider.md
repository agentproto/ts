---
"@agentproto/sandbox-daytona": minor
"@agentproto/sandbox-box": patch
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Add `@agentproto/sandbox-daytona`, a real Daytona sandbox provider (persistent sandbox, daemon behind a preview URL, pause/resume, exec, file transfer, exposed ports), wired into the sandbox catalog, the registry (`DAYTONA_API_KEY`, capabilities) and the CLI's bundled providers. Box is now called boat (boat.dev): labels and docs say so, `BOAT_API_KEY` is accepted as an alias of `BOX_API_KEY`, and the `box` slug, package and legacy API URL are unchanged.
