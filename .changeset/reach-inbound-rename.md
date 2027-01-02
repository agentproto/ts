---
"@agentproto/reach": minor
---

Rename the CONVERSE contract (`converse/v1`) to INBOUND (`inbound/v1`, AIP-84), the inbound counterpart to REACH: `InboundMessage`, `InboundOrigin`, `InboundReply`, `InboundCapabilities`, `InboundAudience`, `inboundRefusal`, `parseInboundOrigin`, `parseInboundMessage`, `parseInboundReply`, `parseInboundCapabilities`, `inboundAudienceOf`, `inboundOriginMatches` and `checkInboundMessageAgainstCapabilities`, with the source files renamed to `inbound-types.ts` and `inbound.ts`. The published CONVERSE names remain as deprecated aliases for one release, and `converse/v1` is accepted as a legacy schema id when reading and normalized to `inbound/v1`.
