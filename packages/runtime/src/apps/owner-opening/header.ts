/** The header that carries an owner session key. Nothing else of the daemon reads it: it is never a bearer, a query token or a cookie. */
export const OWNER_KEY_HEADER = "x-agentproto-owner-key"
