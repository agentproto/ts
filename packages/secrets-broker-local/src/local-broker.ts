import path from "node:path"
import type { AccessRequest, Broker, RequestAccessInput } from "@agentproto/secrets/broker"
import { LocalBrokerAdmin, type LocalBrokerAdminOptions } from "./admin.js"
import { LocalBrokerAgent } from "./agent.js"

/**
 * Full `Broker` for a runtime adapter that holds the admin right: admin ops go
 * to admin.sock, `requestAccess`/`requestStatus` go to agent.sock exactly as an
 * agent would issue them. Hand agents `agentClient()` (agent.sock only).
 */
export class LocalBroker extends LocalBrokerAdmin implements Broker {
  readonly agent: LocalBrokerAgent
  constructor(opts: LocalBrokerAdminOptions) {
    super(opts)
    this.agent = new LocalBrokerAgent({ agentSocket: path.join(opts.stateDir, "agent.sock") })
  }
  requestAccess(i: RequestAccessInput): Promise<AccessRequest> {
    return this.agent.requestAccess(i)
  }
  requestStatus(id: string): Promise<AccessRequest> {
    return this.agent.requestStatus(id)
  }
  /** A client restricted to the agent plane, safe to give to an agent. */
  agentClient(): LocalBrokerAgent {
    return this.agent
  }
}
