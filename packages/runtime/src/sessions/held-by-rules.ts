/**
 * Whether a session's permission requests are held for the daemon to judge: the operator asked for it (`permissionHold`),
 * or the daemon's rules do (`heldByRules`, set on the session by `approvals/native-lines`: only the requests a written rule
 * speaks about reach the daemon, every other one keeps the answer it always had).
 */
export const isHeld = (rt: { permissionHold?: boolean | undefined; agentSession?: { heldByRules?: boolean | undefined } | undefined }): boolean =>
  rt.permissionHold === true || rt.agentSession?.heldByRules === true
