/** Permissions stored on a host-scoped pairing. Paths are local to the host. */
export interface HostGrant {
  v: 1
  actions: Array<"start" | "prompt" | "read" | "stop">
  folders: string[]
  confinement: "enforced" | "start-only"
  maxSessions?: number
  expiresAt?: string
}
