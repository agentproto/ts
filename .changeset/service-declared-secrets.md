---
"@agentproto/runtime": minor
---

An app service started by the app supervisor now receives the secrets its app declares under `requires.secrets`, resolved the same way as for embedded drivers.

At start, each declared name is resolved like a declared name for an embedded driver: the app secret store first (service `agentproto.app-secret`, account `<appId>/<name>`), then the daemon environment while the environment fallback is on, with the same audit lines (a truncated hash of the value, never the value) and the same once-per-name warning. The value is added to the service process environment, under any data binding of the same name and never over a name the host sets for the service itself. A declared name with no value anywhere is left out (one `app-secret.missing` line) and the service starts without it. Because the child then holds credentials, its output is kept out of host logs, as for a service with a credentialed data binding. On-demand services get the same environment at each start. Values are read at start and kept for restarts of that start; a changed value needs a service restart. A service child still inherits the daemon environment as a whole, so turning the fallback off does not remove an inherited variable from it.
