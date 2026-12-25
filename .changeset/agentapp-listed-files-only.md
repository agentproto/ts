---
"@agentproto/app": patch
"@agentproto/runtime": patch
---

Opening a `.agentapp` is stricter: the archive must hold exactly the files its manifest lists, each listed once, with no link, and the manifest's id and version must be those of the app's APP.md. The metadata files macOS may add to an archive (`._name`) are left out instead of being installed. An install or an update from a catalog also refuses a package that is not the app and version its catalog entry announces.
