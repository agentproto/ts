/**
 * The System Settings pane of each privacy service, and the one thing the
 * daemon does on an approval: open it. Opening a pane grants nothing; nothing
 * here writes a privacy setting, runs `tccutil` or drives the interface.
 *
 * The URL always comes from this table, never from the log or from a request.
 * The pane anchors are Apple's and undocumented; one that no longer exists
 * opens Privacy & Security at its top.
 */

export interface SettingsPane {
  /** The name of the pane as System Settings shows it. */
  name: string
  url: string
}

const pane = (name: string, anchor: string): SettingsPane => ({
  name,
  url: `x-apple.systempreferences:com.apple.preference.security?${anchor}`,
})

const FILES = pane("Files and Folders", "Privacy_FilesAndFolders")

/** One entry per service of `BLOCKING_SERVICES` (a test holds the two together). */
export const SETTINGS_PANES: Readonly<Record<string, SettingsPane>> = {
  kTCCServiceSystemPolicyAllFiles: pane("Full Disk Access", "Privacy_AllFiles"),
  kTCCServiceSystemPolicyAppBundles: pane("App Management", "Privacy_AppBundles"),
  kTCCServiceSystemPolicyAppDataDetailed: FILES,
  kTCCServiceSystemPolicyDocumentsFolder: FILES,
  kTCCServiceSystemPolicyDesktopFolder: FILES,
  kTCCServiceSystemPolicyDownloadsFolder: FILES,
  kTCCServiceSystemPolicyNetworkVolumes: FILES,
  kTCCServiceSystemPolicyRemovableVolumes: FILES,
  kTCCServiceAppleEvents: pane("Automation", "Privacy_Automation"),
  kTCCServiceAccessibility: pane("Accessibility", "Privacy_Accessibility"),
  kTCCServiceScreenCapture: pane("Screen Recording", "Privacy_ScreenCapture"),
  kTCCServicePhotos: pane("Photos", "Privacy_Photos"),
  kTCCServiceAddressBook: pane("Contacts", "Privacy_Contacts"),
  kTCCServiceCalendar: pane("Calendars", "Privacy_Calendars"),
  kTCCServiceReminders: pane("Reminders", "Privacy_Reminders"),
  kTCCServiceCamera: pane("Camera", "Privacy_Camera"),
  kTCCServiceMicrophone: pane("Microphone", "Privacy_Microphone"),
}

/** Opens a pane on the Mac's screen. Rejects when macOS would not open it. */
export async function openSettingsPane(url: string): Promise<void> {
  const { execFile } = await import("node:child_process")
  await new Promise<void>((resolve, reject) => {
    execFile("/usr/bin/open", [url], { timeout: 10_000 }, err => (err ? reject(err) : resolve()))
  })
}
