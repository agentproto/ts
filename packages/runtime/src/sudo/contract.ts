import { z } from "zod"

const machine = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/)
export const sudoPackageOperationSchema = z.object({
  operation: z.enum(["install", "upgrade"]),
  id: z.string().max(128).regex(/^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*$/),
  source: z.literal("winget"),
  version: z.string().max(64).regex(/^[0-9][A-Za-z0-9]*(?:[.+_-][A-Za-z0-9]+)*$/),
}).strict()

export const sudoRequestSchema = sudoPackageOperationSchema.extend({ target: machine }).strict()
export const sudoStatusSchema = z.object({
  id: z.string().regex(/^(?:[a-f0-9-]{36}|apr_[a-f0-9]{20})$/),
  target: machine,
}).strict()

export const sudoPolicySchema = z.object({
  machine: machine.refine(name => name.toLowerCase() !== "local"),
  packages: z.array(sudoPackageOperationSchema).max(500).default([]),
  agents: z.array(z.string().min(1).max(128)).max(500).default([]),
  /** Pairing-record fingerprints this host accepts peer requests from. This is
   *  the controller's fingerprint as the RECEIVING daemon sees it in its own
   *  pairings list (derived from the client's first-contact key), not the
   *  controller's `peers[].fingerprint` below. A mismatch answers
   *  `peer_not_authorized`. */
  incomingPeers: z.array(z.string().regex(/^[a-f0-9]{32}$/)).max(100).default([]),
  broker: z.literal("windows").optional(),
  authority: z.object({
    url: z.string().url(),
    tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]{0,100}$/),
  }).strict().optional(),
  peers: z.array(z.object({
    machine: machine.refine(name => name.toLowerCase() !== "local"),
    /** The TARGET host's daemon identity fingerprint (what HostRegistry and a
     *  pairing offer carry), the one this daemon dials for `machine`. */
    fingerprint: z.string().regex(/^[a-f0-9]{32}$/),
  }).strict()).max(100).default([]),
}).strict()

export type SudoPolicy = z.input<typeof sudoPolicySchema>
export type SudoAction = "request" | "status"
export type SudoRequest = z.infer<typeof sudoRequestSchema>
export type SudoStatus = z.infer<typeof sudoStatusSchema>

export const sudoResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    id: sudoStatusSchema.shape.id,
    machine,
    status: z.enum(["registered", "pending", "denied", "expired", "ticket_issued",
      "queued", "running", "succeeded", "failed", "indeterminate"]),
    package: sudoPackageOperationSchema,
    /** The signed broker envelope, present only once the authority issued it. */
    ticket: z.string().max(8192).optional(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.enum([
      "sudo_disabled", "invalid_input", "wrong_machine", "package_not_allowed",
      "peer_not_configured", "peer_not_authorized", "unsupported_peer_capability", "peer_unavailable",
      "request_not_found", "request_capacity", "authority_unavailable", "broker_unavailable",
    ]),
  }),
])
export type SudoResult = z.infer<typeof sudoResultSchema>

export const SUDO_APPROVAL_KIND = "sudo_winget_package"
export const SUDO_TICKET_MAX_AGE_SECONDS = 300

export const sudoIntentSchema = sudoPackageOperationSchema.extend({
  machine,
  audience: z.string().regex(/^[a-f0-9]{32}$/),
  agentSid: z.string().regex(/^S-1-5-21(?:-[0-9]{1,10}){4}$/),
  keyId: z.string().regex(/^[a-f0-9]{64}$/),
  architecture: z.enum(["X64", "Arm64"]),
  installerType: z.enum(["Msi", "Wix"]),
}).strict()
export type SudoIntent = z.infer<typeof sudoIntentSchema>
