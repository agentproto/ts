export type LocalTtsErrorCode =
  | "INVALID_CARD"
  | "ENGINE_MISSING"
  | "ENGINE_FAILED"
  | "MODEL_NOT_DOWNLOADED"
  | "UNKNOWN_VOICE"
  | "UNSUPPORTED_LANGUAGE"
  | "ACKNOWLEDGEMENT_REQUIRED"

/** Typed error with a stable code for the clear local setup and call failures. */
export class LocalTtsError extends Error {
  readonly code: LocalTtsErrorCode

  constructor(code: LocalTtsErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "LocalTtsError"
    this.code = code
  }
}
