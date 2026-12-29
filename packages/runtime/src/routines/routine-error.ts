export type RoutineErrorCode =
  | "ROUTINE_NOT_FOUND"
  | "ROUTINE_FINGERPRINT_MISMATCH"
  | "ROUTINE_UNRESOLVED"
  | "ROUTINE_INVALID"

export class RoutineError extends Error {
  constructor(readonly code: RoutineErrorCode, message: string) {
    super(message)
    this.name = "RoutineError"
  }
}
