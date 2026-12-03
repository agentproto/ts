# permissions_list

List permission requests currently HELD across all permission-hold sessions
(spawned with `permissionHold`). Each entry carries the id, session id, session
adapter/title/label, the tool being requested, its raw input when the driver
supplied one (harness-shaped — don't assume a stable schema), the offered
options, and the age.

Resolve one with `permissions_respond`. Optionally filter by `sessionId`. An
empty list means nothing is waiting on a decision.

COMPACT BY DEFAULT: each entry is a slim projection; the ACP `text` line,
`_meta` payload and `toolCallId` echo are behind `full: true` /
`compact: false`.
