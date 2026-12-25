/** Wires a gateway's sessions and installed apps to the refusals of an app's session (`refusal.ts`). */

import type { SessionsRegistry } from "../../sessions/types.js"
import { resolveRepoMaintenanceApp } from "../../git/maintain-run-tool.js"
import { hostProblemOf } from "../install/minimum-release.js"
import { declaringAppOfWorkflowFile } from "../workflow-file-owner.js"
import type { AppRegistry } from "../registry.js"
import { appOfWorkflowRun } from "../isolated/reach.js"
import { installAppSessionSource } from "./lookup.js"

export function installAppSessionRefusals(sessions: Pick<SessionsRegistry, "get">, appRegistry: Pick<AppRegistry, "listApps" | "getRun" | "getApp" | "hostRelease">, doorOn: () => boolean): void {
  installAppSessionSource({
    sessions,
    doorOn,
    declaringApp: path => declaringAppOfWorkflowFile(appRegistry, path),
    appOfRun: appOfWorkflowRun,
    appOfAppRun: appRunId => appRegistry.getRun(appRunId)?.appId,
    isInstalled: appId => appRegistry.listApps().some(a => a.appId === appId),
    hostProblem: appId => {
      const app = appRegistry.getApp(appId)
      return app === undefined ? undefined : hostProblemOf(appRegistry, app)
    },
    maintenanceAppDir: () => {
      try {
        return resolveRepoMaintenanceApp().appDir
      } catch {
        return undefined // the package is not there: no app to exempt
      }
    },
  })
}
