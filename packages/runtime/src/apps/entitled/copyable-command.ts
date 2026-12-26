/**
 * EXPERIMENTAL. Commands a user is told to copy into a terminal. What comes from
 * a catalog goes into one only when no shell can read it as anything but text:
 * a well formed address may still hold `$(...)`, `;`, `&`, `|` or a quote.
 */

const APP_ID = /^@[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/

/** Letters, digits and `-._~/:?=`, inert between double quotes in POSIX shells,
 *  PowerShell and cmd. `%` is left out: cmd replaces `%NAME%` with the user's
 *  variable, which would then be sent to that address. */
const ADDRESS = /^https:\/\/[A-Za-z0-9._~/:?=-]+$/

export const isCopyableAppId = (appId: string): boolean => APP_ID.test(appId)
export const isCopyableAddress = (url: string): boolean => ADDRESS.test(url)

/** How the user records a license. An address that is not safe to copy is not
 *  shown: it goes through the configuration file, which no shell reads. */
export function licenseAddAdvice(appId: string, catalogUrl: string): string {
  if (!isCopyableAppId(appId)) throw new Error("the app id is not of the form @scope/name")
  const command = `agentproto app license add "${appId}"`
  return isCopyableAddress(catalogUrl)
    ? `Ask them to run, in their own terminal: ${command} --catalog "${catalogUrl}"`
    : "The address of its catalog holds characters a terminal could run, so it must not be put in a command. " +
        `Ask them to add it to \`catalog.sources\` in the agentproto config, then to run, in their own terminal: ${command}`
}
