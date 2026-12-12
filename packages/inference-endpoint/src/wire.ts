/**
 * Zod schemas for the JSON the proxy reads at its boundaries: inbound request
 * bodies (Anthropic Messages, OpenAI Chat Completions) and upstream response
 * bodies / SSE events (OpenAI chat completions and chunks, Anthropic messages
 * and stream events).
 *
 * The proxy is a pass-through: it rewrites a few known fields and forwards
 * everything else untouched, and it must keep accepting the loose shapes real
 * clients and upstreams send. So the boundary type is a JSON object whose
 * values are `unknown`, narrowed at each use site with the same checks the
 * code always made. A record schema keeps the input's keys and their order, so
 * a parsed object re-serializes byte for byte. Parsing replaces the `any` that
 * `JSON.parse` returns with a checked type; it adds no validation rule.
 */
import { z } from 'zod';

/** Any JSON object, keys preserved, values unchecked. */
export const jsonObjectSchema = z.record(z.string(), z.unknown());
export type JsonObject = z.infer<typeof jsonObjectSchema>;

/** The value narrowed to a JSON object, or undefined when it is not one. */
export function asJsonObject(value: unknown): JsonObject | undefined {
  const r = jsonObjectSchema.safeParse(value);
  return r.success ? r.data : undefined;
}

/**
 * Parse a request body that must be a JSON object. Throws the `JSON.parse`
 * SyntaxError for invalid JSON (unchanged), and a plain Error when the JSON is
 * valid but not an object; callers already map a throw to a 400.
 */
export function parseJsonObjectBody(text: string): JsonObject {
  const parsed: unknown = JSON.parse(text);
  const obj = asJsonObject(parsed);
  if (!obj || Array.isArray(parsed)) throw new Error('Request body must be a JSON object');
  return obj;
}

/** Parse JSON text into a JSON object, or undefined (invalid JSON or not an object). */
export function tryParseJsonObject(text: string): JsonObject | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return asJsonObject(parsed);
}

/** Text of one content entry: a bare string, or an object's `text` (else ''). */
export function contentPartText(part: unknown): unknown {
  if (typeof part === 'string') return part;
  return asJsonObject(part)?.text ?? '';
}

/** A tool definition's name in either wire shape (Anthropic `{name}`, OpenAI `{function:{name}}`), '' when it has none. */
export function toolName(tool: unknown): unknown {
  const t = asJsonObject(tool);
  if (!t) return '';
  return t.name || asJsonObject(t.function)?.name || '';
}

/** The message of a caught value (an Error's `message`, else its string form). */
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * `value && value[key]` over a JSON value, typed: a falsy value is returned
 * as is, an object yields its `key`, an array its element at a numeric `key`,
 * anything else yields undefined.
 */
export function andGet(value: unknown, key: string): unknown {
  if (!value) return value;
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return /^\d+$/.test(key) ? items[Number(key)] : undefined;
  }
  return asJsonObject(value)?.[key];
}
