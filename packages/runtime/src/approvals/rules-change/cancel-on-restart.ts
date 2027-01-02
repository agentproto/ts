import { MCP_INPUT_REQUIRED_KIND } from "../request-intake/caller-fields.js"
import { writeApprovalRecord } from "../store.js"
import type { ApprovalRecord } from "../types.js"

/** A relay card never survives a restart: cancels the pending ones, on disk and in the table. */
export function cancelRelayCardsOnRestart(approvals: Map<string, ApprovalRecord>, homeDir: string): void {
  for (const [id, rec] of approvals) {
    if (rec.status === "pending" && rec.kind === MCP_INPUT_REQUIRED_KIND) {
      const cancelled = { ...rec, status: "cancelled" as const, cancelledAt: new Date().toISOString(), cancelReason: "daemon_restart" }
      writeApprovalRecord(homeDir, cancelled)
      approvals.set(id, cancelled)
    }
  }
}
