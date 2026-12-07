/** Stable error codes raised by the control engine (a subset of the tool error table). */
export type CourseErrorCode =
  | "invalid_input"
  | "prediction_frozen"
  | "prediction_not_frozen"
  | "invalid_course"

/** A caller or course-authoring mistake, as opposed to a pedagogical refusal (`not_yet`). */
export class CourseError extends Error {
  readonly code: CourseErrorCode
  constructor(code: CourseErrorCode, message: string) {
    super(message)
    this.name = "CourseError"
    this.code = code
  }
}
