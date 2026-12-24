import type { HarnessRequests } from "./requests.js"

let installed: HarnessRequests | undefined

/** The daemon's harness requests, installed once at boot (like the call gate). Absent: a held `ask` keeps the wait it always had. */
export function installHarnessRequests(requests: HarnessRequests | undefined): void {
  installed = requests
}

export const installedHarnessRequests = (): HarnessRequests | undefined => installed
