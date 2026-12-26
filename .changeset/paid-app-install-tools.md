---
"@agentproto/runtime": minor
---

Experimental: `app_install`, `app_resync`, `app_provision`, `app_install_plan` and `app_install_plan_apply` handle paid apps. The entitlement recorded for the app is checked before anything is downloaded or changed; a refused update leaves the installed app and its data intact. `app_install` accepts `licenseFile`, the path of a file holding an entitlement (never the entitlement itself), for a publisher the user has already confirmed: a tool call cannot confirm a new one. The install record notes the license id. When a catalog entry gives `source.archiveSha256`, for a free app too, the downloaded file is checked against it before it is opened; a paid entry without it is refused. The catalog of a confirmed publisher is read after the configured ones, with origin `publisher`.
