import type { ToolResult } from "./types.js"

/**
 * AIP-14 conventional error codes. Tool-specific codes MAY use a domain
 * prefix (`"stripe:card_declined"`).
 */
export type ToolErrorCode =
  | "input_invalid"
  | "output_invalid"
  | "unauthorised"
  | "not_found"
  | "rate_limited"
  | "timeout"
  | "upstream_error"
  | "internal"
  | (string & {})

export interface ToolErrorPayload {
  code: ToolErrorCode
  message: string
  retryable?: boolean
  cause?: unknown
}

/**
 * Registry-wide brand every {@link ToolError} carries. `Symbol.for` returns
 * the same symbol in every copy of this module, so an error thrown by a tool
 * built against one copy (an app or harness bundling `@agentproto/tool`, or
 * the SDK) is still recognised by the daemon, which bundles its own copy.
 */
export const TOOL_ERROR_BRAND: unique symbol = Symbol.for("agentproto.tool.ToolError")

/**
 * Is `value` a {@link ToolError}, from this copy of the module or any other?
 * True for a branded error, and for an error from an older, unbranded copy
 * that still has the `ToolError` shape (`name === "ToolError"`, string
 * `code`).
 */
export function isToolError(value: unknown): value is ToolError {
  if (!(value instanceof Error)) return false
  if ((value as unknown as Record<symbol, unknown>)[TOOL_ERROR_BRAND] === true) return true
  return value.name === "ToolError" && typeof (value as { code?: unknown }).code === "string"
}

/**
 * Structured error thrown by tool bodies. Adapters wrap this into the
 * standard {@link ToolResult} envelope; bodies MUST throw it (never
 * return error objects).
 *
 * `err instanceof ToolError` is brand-based (see {@link isToolError}), not
 * prototype-based, so it holds across bundled copies of this package.
 * Subclasses keep the ordinary prototype check.
 */
export class ToolError extends Error {
  readonly code: ToolErrorCode
  readonly retryable: boolean
  readonly cause: unknown

  static [Symbol.hasInstance](value: unknown): boolean {
    if (this === ToolError) return isToolError(value)
    return Function.prototype[Symbol.hasInstance].call(this, value)
  }

  constructor(payload: ToolErrorPayload) {
    super(payload.message)
    this.name = "ToolError"
    this.code = payload.code
    this.retryable = payload.retryable ?? false
    this.cause = payload.cause
    Object.defineProperty(this, TOOL_ERROR_BRAND, { value: true })
  }

  toJSON(): ToolErrorPayload {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.cause !== undefined ? { cause: this.cause } : {}),
    }
  }
}

/**
 * Wrap an unknown thrown value into a {@link ToolError}. Used by adapters
 * to normalise non-ToolError throws into the standard envelope.
 *
 * A ToolError from another copy of this module (see {@link isToolError}) is
 * returned as-is: it has `code` and `message`, but not necessarily this
 * copy's methods (`toJSON`) or `retryable` / `cause`. Read its fields, as
 * {@link toToolResult} does, rather than call its methods.
 */
export function toToolError(thrown: unknown): ToolError {
  if (isToolError(thrown)) return thrown
  if (thrown instanceof Error) {
    return new ToolError({
      code: "internal",
      message: thrown.message,
      cause: thrown,
    })
  }
  return new ToolError({
    code: "internal",
    message: String(thrown),
    cause: thrown,
  })
}

/**
 * Adapter helper: project a thrown ToolError (or any throw) into the
 * standard {@link ToolResult} envelope. Adapters MUST do this; bodies MUST NOT.
 */
export function toToolResult<T>(
  value: T | undefined,
  thrown: unknown
): ToolResult<T> {
  if (thrown !== undefined) {
    const err = toToolError(thrown)
    // Read the fields rather than call `toJSON()`: the error may come from
    // another copy of this module (see isToolError) with no such method.
    return {
      ok: false,
      error: {
        code: err.code,
        message: err.message,
        retryable: err.retryable === true,
        ...(err.cause !== undefined ? { cause: err.cause } : {}),
      },
    }
  }
  return { ok: true, value: value as T }
}
