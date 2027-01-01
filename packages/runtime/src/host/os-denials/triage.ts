/**
 * What a real macOS denial means for an agent, and the rules that keep nearly
 * all of them quiet. Pure: a denial in, a verdict out.
 *
 * A denial is a CANDIDATE only when it could stop an agent's work. Everything
 * else is counted for the daily digest and never interrupts anyone:
 *  - a service that has no visible effect, or that no agent can need
 *    (`DeveloperTool`, `ListenEvent`, services unknown to this table);
 *  - an app updater (the denial is its own, not the agent's);
 *  - a system background program (Spotlight, the Dock, the location daemon...);
 *  - a denial with no accessing program, which no session can be found from.
 *
 * A candidate still needs a session (`attribute.ts`) and a failing tool in
 * that session (`watcher.ts`) before anyone hears of it.
 */

import { createHash } from "node:crypto"
import { basename } from "node:path"

import type { OsDenial } from "./parse.js"

export interface ServiceInfo {
  /** What a person reads, in a few words. */
  label: string
  /** A short noun for what the agent could not do. */
  wants: string
}

/** The services whose denial can block an agent's work. A service not listed here is never a candidate. */
export const BLOCKING_SERVICES: Readonly<Record<string, ServiceInfo>> = {
  kTCCServiceSystemPolicyAllFiles: { label: "Full Disk Access", wants: "read protected files" },
  kTCCServiceSystemPolicyAppBundles: { label: "App Management", wants: "modify an installed app" },
  kTCCServiceSystemPolicyAppDataDetailed: { label: "Other apps' data", wants: "read another app's data" },
  kTCCServiceSystemPolicyDocumentsFolder: { label: "Documents folder", wants: "read the Documents folder" },
  kTCCServiceSystemPolicyDesktopFolder: { label: "Desktop folder", wants: "read the Desktop folder" },
  kTCCServiceSystemPolicyDownloadsFolder: { label: "Downloads folder", wants: "read the Downloads folder" },
  kTCCServiceSystemPolicyNetworkVolumes: { label: "Network volumes", wants: "read a network volume" },
  kTCCServiceSystemPolicyRemovableVolumes: { label: "Removable volumes", wants: "read a removable volume" },
  kTCCServiceAppleEvents: { label: "Automation", wants: "control another app" },
  kTCCServiceAccessibility: { label: "Accessibility", wants: "control the interface" },
  kTCCServiceScreenCapture: { label: "Screen Recording", wants: "capture the screen" },
  kTCCServicePhotos: { label: "Photos", wants: "read the photo library" },
  kTCCServiceAddressBook: { label: "Contacts", wants: "read contacts" },
  kTCCServiceCalendar: { label: "Calendars", wants: "read calendars" },
  kTCCServiceReminders: { label: "Reminders", wants: "read reminders" },
  kTCCServiceCamera: { label: "Camera", wants: "use the camera" },
  kTCCServiceMicrophone: { label: "Microphone", wants: "use the microphone" },
}

/** Updaters of other products: their refusal is theirs, and nothing of the agent's waits on it. */
const UPDATER_RE = /keystone|googleupdater|autoupdate|sparkle|softwareupdate|updater|installd/i

/** System background programs that ask for rights all day on their own. */
const SYSTEM_BACKGROUND_RE =
  /^com\.apple\.(?:dock|spotlight|routined|managedcorespotlightd|imautomatichistorydeletionagent|xprotect|mds|cloudd|photolibraryd|photoanalysisd|suggestd|akd|assistantd|bird)\b/i

/** Paths of the system's own daemons. `/usr/bin` and `/bin` are NOT here: an agent's `find` or `ls` lives there. */
const SYSTEM_DAEMON_PATH_RE = /^\/(?:System\/Library\/|System\/Applications\/|Library\/Apple\/|usr\/libexec\/|usr\/sbin\/)/

export type TriageVerdict =
  | { kind: "candidate"; service: ServiceInfo }
  | { kind: "digest"; reason: "not-blocking" | "updater" | "system-background" | "no-accessing-program" }

export function triageDenial(d: OsDenial): TriageVerdict {
  const service = BLOCKING_SERVICES[d.service]
  if (!service) return { kind: "digest", reason: "not-blocking" }
  const who = d.accessing
  if (!who) return { kind: "digest", reason: "no-accessing-program" }
  const names = [who.identifier, d.responsible?.identifier ?? "", who.path ?? "", d.responsible?.path ?? ""]
  if (names.some(n => UPDATER_RE.test(n))) return { kind: "digest", reason: "updater" }
  // An app rewriting an app bundle is an app updating itself (a browser launched by a script does it at start).
  if (d.service === "kTCCServiceSystemPolicyAppBundles" && who.path !== undefined && /\.app\//.test(who.path)) {
    return { kind: "digest", reason: "updater" }
  }
  if (SYSTEM_BACKGROUND_RE.test(who.identifier) || (who.path !== undefined && SYSTEM_DAEMON_PATH_RE.test(who.path))) {
    return { kind: "digest", reason: "system-background" }
  }
  return { kind: "candidate", service }
}

/** What a tool result must show for a denial to count as "this blocked something". */
export const BLOCKED_TOOL_RE = /\bEPERM\b|operation not permitted|not authori[sz]ed|\(-1743\)|\b-1743\b/i

/**
 * Untrusted text (a program name taken from the log) made safe to show: its
 * file name only (never a directory, so no personal path leaves the Mac),
 * a short allow-list of characters, bounded. An empty result reads "a program".
 */
export function safeProgramName(raw: string | undefined, max = 40): string {
  if (!raw) return "a program"
  const name = basename(raw.replace(/\\/g, "/"))
    .replace(/[^A-Za-z0-9._ +()-]/g, "")
    .trim()
    .slice(0, max)
  return name.length > 0 ? name : "a program"
}

/** The program a person would name for this denial: the one that made the access. */
export function programOfDenial(d: OsDenial): string {
  return safeProgramName(d.accessing?.path ?? d.accessing?.identifier)
}

/** The program that would need the right: the one macOS holds responsible (an agent's `find` runs under `node`). */
export function granteeOfDenial(d: OsDenial): string {
  const who = d.responsible ?? d.accessing
  return safeProgramName(who?.path ?? who?.identifier)
}

/**
 * The only program names the owner's card prints. A file name is chosen by
 * whoever wrote or copied the file, so any other name is not shown at all. A
 * listed name says what the file is called, not what it is.
 */
export const KNOWN_PROGRAMS: ReadonlySet<string> = new Set([
  "node", "bun", "deno", "npm", "npx", "pnpm", "yarn", "python", "python3", "ruby", "perl",
  "bash", "zsh", "sh", "git", "gh", "ssh", "find", "ls", "cat", "cp", "mv", "rm", "grep", "rg",
  "sed", "awk", "tar", "rsync", "curl", "sqlite3", "osascript", "open", "claude", "codex", "opencode",
  "Terminal", "iTerm2", "Finder", "Safari", "Google Chrome", "Google Chrome for Testing",
  "chrome-headless-shell", "Code", "Cursor",
])

/**
 * What the watcher keys a denial on: the full paths of the program that made the
 * access and of the one held responsible. Undefined when the accessing program
 * has no path: nothing then says it is the same program as before.
 */
export function sourceKeyOfDenial(d: OsDenial): string | undefined {
  if (!d.accessing?.path) return undefined
  return createHash("sha256").update(`${d.accessing.path}\0${d.responsible?.path ?? ""}`).digest("hex").slice(0, 16)
}

/** Tells two programs of the same name, or of no listed name, apart without printing anything of theirs. */
export function granteeKeyOfDenial(d: OsDenial): string {
  const who = d.responsible ?? d.accessing
  return createHash("sha256").update(who?.path ?? who?.identifier ?? "").digest("hex").slice(0, 16)
}
