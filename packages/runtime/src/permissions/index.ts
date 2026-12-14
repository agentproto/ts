/**
 * The permissions folder's public surface: the shared target grammar and the
 * principal derived from an approval origin. `index.ts` exports this barrel in
 * one line so the flat entry point stays within its freeze cap.
 */
export * from "./target-id.js"
export { principalOfOrigin } from "../approvals/origin.js"
