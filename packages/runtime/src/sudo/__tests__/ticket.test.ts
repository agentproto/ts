import { generateKeyPairSync, verify } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { createApprovalsEngine } from "../../approvals/engine.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { SUDO_APPROVAL_KIND, type SudoIntent } from "../contract.js"
import { signSudoTicket, sudoKeyId } from "../ticket.js"

it("pins the decision payload and keeps exactly one ticket across authority restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sudo-approval-"))
  try {
    const loadEngine = () => createApprovalsEngine({
      homeDir: dir, sessionEvents: createSessionEventBus(), channels: ["telegram"], sudoAuthority: true,
    })
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
    const intent: SudoIntent = {
      operation: "install", id: "Git.Git", source: "winget", version: "2.51.0", machine: "pc",
      audience: "ab".repeat(16), agentSid: "S-1-5-21-1-2-3-1001", keyId: sudoKeyId(privateKey),
      architecture: "X64", installerType: "Msi",
    }
    const engine = loadEngine()
    const request = engine.request({
      kind: SUDO_APPROVAL_KIND, title: "Test", preview: {}, payload: intent,
      approver: "human", channels: ["telegram"],
    }, { sessionId: "test-requester" })
    const mint = (record: Readonly<typeof request>) => signSudoTicket(privateKey, intent, record.id, record.decision!.decidedAt)
    const actors = new Set(["123"])
    expect(() => engine.consumeSudo(request.id, intent, "telegram", actors, mint)).toThrow()
    await engine.decideByChannel(request.id, "approve", "telegram", {
      ipAddress: "127.0.0.1", userAgent: "test", actorId: "123",
    })
    expect(() => engine.consumeSudo(request.id, { ...intent, version: "2.52.0" }, "telegram", actors, mint)).toThrow()
    expect(() => engine.consumeSudo(request.id, intent, "telegram", new Set(["456"]), mint)).toThrow()
    const consumed = engine.consumeSudo(request.id, intent, "telegram", actors, mint)
    const restarted = loadEngine()
    expect(restarted.consumeSudo(request.id, intent, "telegram", actors, () => {
      throw new Error("already minted")
    })).toEqual(consumed)
    const [payload, signature] = consumed.sudoTicket!.envelope.split(".").map(piece => Buffer.from(piece, "base64"))
    expect(verify("sha256", payload!, publicKey, signature!)).toBe(true)
    const decoded = JSON.parse(payload!.toString("utf8"))
    expect(decoded).toMatchObject({ ...intent, approval: request.id })
    expect(decoded.expires - decoded.issued).toBe(300)
    expect(() => signSudoTicket(privateKey, intent, request.id, new Date(Date.now() - 301_000).toISOString())).toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
