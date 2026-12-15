import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { win32 } from "node:path"
import { promisify } from "node:util"
import { z } from "zod"
import type { SudoResult } from "./contract.js"

const exec = promisify(execFile)
const INBOX = "HKCU\\Software\\AgentprotoSudo"
const MAX_BROKER_RUN_MS = 21 * 60 * 1000
const resultSchema = z.object({
  id: z.string(),
  machine: z.string(),
  operation: z.string(),
  package: z.string(),
  version: z.string(),
  state: z.enum(["running", "succeeded", "failed"]),
  utc: z.iso.datetime({ offset: true }),
})
type Receipt = Extract<SudoResult, { ok: true }>
type BrokerStatus = "queued" | "running" | "succeeded" | "failed" | "indeterminate"

export function createWindowsSudoBroker() {
  const windowsDir = process.env.SystemRoot
  const programFiles = process.env.ProgramW6432 ?? process.env.ProgramFiles
  if (process.platform !== "win32" || !windowsDir || !programFiles ||
      !win32.isAbsolute(windowsDir) || !win32.isAbsolute(programFiles)) return undefined
  const reg = win32.join(windowsDir, "System32", "reg.exe")
  const results = win32.join(programFiles, "AgentprotoSudo", "results")
  const regOptions = { windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 }
  let submitting = Promise.resolve()

  async function read(receipt: Receipt): Promise<BrokerStatus | undefined> {
    if (!/^apr_[a-f0-9]{20}$/.test(receipt.id)) return undefined
    try {
      const file = await readFile(win32.join(results, receipt.id + ".json"), "utf8")
      const parsed = resultSchema.safeParse(JSON.parse(file))
      if (!parsed.success) return undefined
      const result = parsed.data
      if (result.id !== receipt.id || result.machine !== receipt.machine || result.package !== receipt.package.id ||
          result.version !== receipt.package.version || result.operation !== receipt.package.operation) return undefined
      if (result.state === "running" && Date.now() - Date.parse(result.utc) > MAX_BROKER_RUN_MS) return "indeterminate"
      return result.state
    } catch {
      return undefined
    }
  }

  async function enqueue(receipt: Receipt, envelope: string): Promise<BrokerStatus> {
    const current = await read(receipt)
    if (current) return current
    if (!/^[A-Za-z0-9+/]+={0,2}\.[A-Za-z0-9+/]+={0,2}$/.test(envelope)) throw new Error("malformed sudo ticket")
    const first = createHash("sha256").update(receipt.id).digest()[0]! % 16
    for (let attempt = 0; attempt < 16; ++attempt) {
      const slot = "Slot" + String((first + attempt) % 16).padStart(2, "0")
      const existing = await exec(reg, ["query", INBOX, "/v", slot], regOptions)
        .then(result => /\sREG_SZ\s+(\S+)/.exec(result.stdout)?.[1], () => undefined)
      if (existing === envelope) return "queued"
      // The untrusted inbox can withhold work. Only the SYSTEM worker validates
      // tickets. Here the timestamp is used solely to reclaim an occupied slot.
      if (existing && occupiesSlot(existing)) continue
      await exec(reg, ["add", INBOX, "/v", slot, "/t", "REG_SZ", "/d", envelope, "/f"], regOptions)
      return "queued"
    }
    throw new Error("sudo broker inbox is full")
  }

  return {
    read,
    enqueue: (receipt: Receipt, envelope: string) => {
      const queued = submitting.then(() => enqueue(receipt, envelope))
      submitting = queued.then(() => undefined, () => undefined)
      return queued
    },
  }
}

function occupiesSlot(envelope: string): boolean {
  if (envelope.length > 8192) return false
  try {
    const payload = JSON.parse(Buffer.from(envelope.split(".")[0]!, "base64").toString("utf8"))
    const now = Math.floor(Date.now() / 1000)
    return Number.isSafeInteger(payload.expires) && payload.expires > now && payload.expires <= now + 300
  } catch {
    return false
  }
}
