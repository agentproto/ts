/**
 * A revival that cannot bring the conversation back, as a type: retrying it cannot help, and a second launch
 * could create one more empty session. Only transient failures (a launch that threw) are retried.
 */
export class ContinuityLostError extends Error {
  override readonly name = "ContinuityLostError"
  /** True when a session was already launched (and may now be running blank): nothing may be sent to it. */
  readonly launched: boolean
  constructor(message: string, launched = false) {
    super(message)
    this.launched = launched
  }
}
