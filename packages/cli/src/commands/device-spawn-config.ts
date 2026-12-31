import { DEVICE_SPAWN_ALLOW_KEY } from "@agentproto/runtime"
import { loadConfigStrict } from "@agentproto/runtime/config"
import { discoverDaemon, httpPostJson, printNoDaemonError } from "./_daemon-helpers.js"

export async function writeDeviceSpawnSetting(
  input: { value: boolean } | { unset: true },
  command: string,
): Promise<number> {
  await loadConfigStrict(undefined, { rejectDuplicateKeys: true })
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, command)
    return 2
  }
  try {
    await httpPostJson(
      `${report.found.url}/tools/config_set`,
      { key: DEVICE_SPAWN_ALLOW_KEY, ...input },
      report.found.token,
    )
    return 0
  } catch (error) {
    process.stderr.write(`${command}: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}
