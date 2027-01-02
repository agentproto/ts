/** Raised when create/delete input fails validation, or the profile file cannot
 *  be written. Distinct type so a host (HTTP route, MCP tool) can map it to a
 *  400 rather than a 500. */
export class AuthProfileValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AuthProfileValidationError"
  }
}
