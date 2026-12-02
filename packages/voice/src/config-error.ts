/**
 * A configuration error raised while resolving a voice brick's settings.
 * Carries a machine-readable `code` and the offending dotted key path so a
 * host can show a useful message without parsing the text.
 */
export class VoiceConfigError extends Error {
  constructor(
    readonly code: "invalid_input",
    readonly key: string,
    message: string,
  ) {
    super(message)
    this.name = "VoiceConfigError"
  }
}

export const invalidInput = (key: string, message: string): VoiceConfigError =>
  new VoiceConfigError("invalid_input", key, message)
