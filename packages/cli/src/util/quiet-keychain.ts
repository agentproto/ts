/**
 * macOS Keychain lookup for credential discovery, with `security`'s own
 * stderr captured instead of inherited.
 *
 * The default lookup behind `discoverCredentials` lets the child inherit the
 * terminal's stderr, so an item that is simply absent (the normal state on a
 * fresh machine) prints macOS's
 * `security: SecKeychainSearchCopyNext: The specified item could not be found
 * in the keychain.` in the middle of `doctor`, `setup` and `auth discover`.
 * Same contract as the default: returns the raw value, throws when the item
 * is absent (the thrown error carries the captured stderr).
 */

import { execFileSync } from "node:child_process"

export type KeychainExec = (
  file: string,
  args: readonly string[],
  opts: { encoding: "utf8"; stdio: ["ignore", "pipe", "pipe"] },
) => string

export function quietKeychainLookup(
  service: string,
  exec: KeychainExec = (file, args, opts) => execFileSync(file, [...args], opts),
): string {
  return exec("security", ["find-generic-password", "-w", "-s", service], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}
