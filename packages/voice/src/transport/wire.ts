/**
 * Browser transport wire format (the whole contract):
 *  - client -> server, binary frame: PCM16 little-endian mono at `inputRate`;
 *  - client -> server, text frame: JSON `{type:"interrupt"}` | `{type:"end"}`;
 *  - server -> client, binary frame: PCM16 little-endian mono at `outputRate`;
 *  - server -> client, text frame: JSON `ready | user | assistant | interrupt |
 *    complete | error | closed`.
 * Audio never travels as base64 inside JSON.
 */

/** Default rate of the microphone audio sent up. */
export const WIRE_INPUT_RATE = 16_000
/** Default rate of the reply audio sent down. */
export const WIRE_OUTPUT_RATE = 24_000

export type ClientControl = { type: "interrupt" } | { type: "end" }

export type ServerMessage =
  | { type: "ready"; inputRate: number; outputRate: number; [extra: string]: unknown }
  | { type: "user"; text: string; final: boolean }
  | { type: "assistant"; text: string; final: boolean }
  | { type: "interrupt" }
  | { type: "complete" }
  | { type: "error"; message: string }
  /** `report` is whatever the host's `report()` returned, if anything. */
  | { type: "closed"; report?: unknown }

const SERVER_TYPES = new Set(["ready", "user", "assistant", "interrupt", "complete", "error", "closed"])

/** Parse a text frame from the server; `undefined` for anything that is not a known message. */
export function parseServerMessage(text: string): ServerMessage | undefined {
  try {
    const m = JSON.parse(text) as { type?: unknown }
    return m && typeof m.type === "string" && SERVER_TYPES.has(m.type) ? (m as ServerMessage) : undefined
  } catch {
    return undefined
  }
}

/** Parse a text frame from the client; `undefined` for anything that is not a known control. */
export function parseClientControl(text: string): ClientControl | undefined {
  try {
    const m = JSON.parse(text) as { type?: unknown }
    return m && (m.type === "interrupt" || m.type === "end") ? ({ type: m.type } as ClientControl) : undefined
  } catch {
    return undefined
  }
}
