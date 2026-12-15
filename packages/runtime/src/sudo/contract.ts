import { z } from "zod"

const machine = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/)
const packageOperation = z.object({
  operation: z.enum(["install", "upgrade"]),
  id: z.string().max(128).regex(/^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*$/),
  source: z.literal("winget"),
  version: z.string().max(64).regex(/^[0-9][A-Za-z0-9]*(?:[.+_-][A-Za-z0-9]+)*$/),
}).strict()

export const sudoRequestSchema = packageOperation.extend({ target: machine }).strict()
export const sudoStatusSchema = z.object({
  id: z.string().uuid(),
  target: machine,
}).strict()

export const sudoPolicySchema = z.object({
  machine: machine.refine(name => name.toLowerCase() !== "local"),
  packages: z.array(packageOperation).max(500).default([]),
  agents: z.array(z.string().min(1).max(128)).max(500).default([]),
  incomingPeers: z.array(z.string().regex(/^[a-f0-9]{32}$/)).max(100).default([]),
  peers: z.array(z.object({
    machine: machine.refine(name => name.toLowerCase() !== "local"),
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
    status: z.literal("registered"),
    package: packageOperation,
  }),
  z.object({
    ok: z.literal(false),
    error: z.enum([
      "sudo_disabled", "invalid_input", "wrong_machine", "package_not_allowed",
      "peer_not_configured", "peer_not_authorized", "unsupported_peer_capability", "peer_unavailable",
      "request_not_found", "request_capacity",
    ]),
  }),
])
export type SudoResult = z.infer<typeof sudoResultSchema>
