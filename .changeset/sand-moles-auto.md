---
"@agentproto/runtime": minor
---

Registerable decision surfaces (REACH step 3). The closed channel list is replaced by an open registry: channels (each carrying its actor proof) and rendering forms register at wiring time, a surface is the declared coupling of a channel and a form, and the implementations live in the host routes and adapter packages. The engine knows no channel by name: `decideByChannel` is the single decide entry (an optional one-time ticket proof is verified and burned inside it), `decideWeb` and `decideByCard` are gone, `CORE_APPROVAL_CHANNELS` is gone, and `createApprovalsEngine` takes the enabled channel ids (`channels`) instead of `webOrigins`/`adapterChannels`. A configured human approval link now enables the telegram channel with no bot bridge — the closed #2971 behavior, obtained by configuration instead of a vendor flag. Existing approval records keep the channels they were created with; readers stay tolerant of earlier ids.
