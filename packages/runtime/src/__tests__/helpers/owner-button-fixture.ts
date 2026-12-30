/** What the host's button would carry, for a test: made with the key under the test's own temporary `AGENTPROTO_HOME`. */

import { mintButtonValue, type ButtonClaims } from "../../apps/owner-opening/button-value.js"

export function testButtonValue(app: string, over: Partial<ButtonClaims> = {}, path?: string): string {
  return mintButtonValue({ app, account: "42", bot: "7000000001", exp: Math.floor(Date.now() / 1000) + 7 * 24 * 3600, epoch: 0, ...over }, path)
}
