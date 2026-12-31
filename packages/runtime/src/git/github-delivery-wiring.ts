import {
  registerSentinelCoalesceRule,
  registerSentinelClassifier,
  registerSentinelRepeatKey,
} from "@agentproto/sentinel"
import { registerGithubDeliveryModule } from "@agentproto/delivery-github"

let registered = false

export function ensureGithubDeliveryRulesRegistered(): void {
  if (registered) return
  registerGithubDeliveryModule({
    registerClassifier: registerSentinelClassifier,
    registerCoalesceRule: registerSentinelCoalesceRule,
    registerRepeatKey: registerSentinelRepeatKey,
  })
  registered = true
}
