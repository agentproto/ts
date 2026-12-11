---
"@agentproto/pairing-host": patch
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

Pairing: standing rendezvous sockets now send a keepalive ping (a socket that misses two pongs is terminated and re-dialed), a socket the broker closes on arrival (`token_in_use`) is logged, and `agentproto pair reconnect` (`POST /pairings/reconnect`) re-dials the loops of offline pairings without restarting the daemon.
