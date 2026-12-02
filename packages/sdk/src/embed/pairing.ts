/**
 * `@agentproto/sdk/embed/pairing` (experimental, for first-party products such
 * as Bureau): host AIP-59 pairing in your own process (offer store, pair/v2
 * handshake), with the device identity it needs and the tunnel frame types.
 * Bundled from `@agentproto/pairing-host`, `@agentproto/secrets/identity` and
 * `@agentproto/acp/tunnel` (internal). May change in a minor release.
 */
export * from "@agentproto/pairing-host"
export * from "@agentproto/secrets/identity"
export type * from "@agentproto/acp/tunnel"
