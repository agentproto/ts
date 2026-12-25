/**
 * Which native daemon tools need a human approval on every call: the ones whose declaration
 * (`tools/native-exposure/declarations.ts`) says `access: "approve"`, the same word an app's
 * `exposes.tools` line uses (AIP-53).
 */

import { NATIVE_TOOL_DECLARATIONS, type NativeToolDeclaration } from "../../tools/native-exposure/declarations.js"

let override: readonly NativeToolDeclaration[] | undefined

/** True when `name` is declared `access: "approve"`. */
export function needsNativeApproval(name: string): boolean {
  return (override ?? NATIVE_TOOL_DECLARATIONS).some(d => d.name === name && d.access === "approve")
}

/** Tests only: read these declarations instead of the real list (a test-only tool that declares `approve`). Undefined restores the real list. */
export function useNativeDeclarationsForTest(list: readonly NativeToolDeclaration[] | undefined): void {
  override = list
}
