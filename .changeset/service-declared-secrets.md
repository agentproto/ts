---
"@agentproto/runtime": minor
---

An app service started by the app supervisor now receives the secrets its app declares under `requires.secrets`, resolved the same way as for embedded drivers.

At start, each declared name that has a value in the app secret store (service `agentproto.app-secret`, account `<appId>/<name>`) is added to the service process environment, on top of the daemon environment and under any data binding of the same name. A declared name with no stored value is left out and the service starts with what the daemon environment already gives it. Every resolution leaves one audit line with a truncated hash of the value, never the value; a miss leaves an `app-secret.missing` line. Because the child then holds credentials, its output is kept out of host logs, as for a service with a credentialed data binding. On-demand services get the same environment at each start. Values are read at start and kept for restarts of that start; a changed value needs a service restart.
