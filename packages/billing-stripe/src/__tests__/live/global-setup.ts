/** Refuse a wrong key before any test file is loaded: a throw here ends the run with a non-zero code. */
import { liveDecision } from "./guard.js"

export default function setup(): void {
  liveDecision(process.env)
}
