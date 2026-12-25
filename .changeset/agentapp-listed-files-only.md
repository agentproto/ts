---
"@agentproto/app": patch
"@agentproto/runtime": minor
---

Opening a `.agentapp` is stricter: the archive must hold exactly the files its manifest lists, each listed once, with no link and no directory without a listed file, and the manifest's id and version must be those of the app's APP.md. The metadata files macOS may add to an archive (`._name`) are left out instead of being installed.

A package that is not the app and version its catalog entry announces is refused, for `.agentapp` packages only (a git source is not checked). `app_install` does this check when it gets a `url`, its `sha256` and a `catalogUrl`, and that configured catalog has an entry with the same address and digest; without `sha256`, without such an entry, or with `file`, nothing is compared. `app_resync` does it for an app installed from a catalog's `.agentapp` entry. `@agentproto/runtime/app-remote-install` exports `announcedPackage` and its `AnnouncedPackage` type, and `stageAgentApp` accepts `announced`.
