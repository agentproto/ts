/**
 * A `jsonSchemaValidator` for the daemon's long-lived MCP clients that
 * compiles each distinct output schema once.
 *
 * The SDK `Client` re-validates tool results against each tool's
 * `outputSchema`: every `listTools()` calls `cacheToolMetadata`, which hands
 * every `outputSchema` to `jsonSchemaValidator.getValidator`. The default
 * `AjvJsonSchemaValidator` calls `ajv.compile(schema)` for any schema without
 * an `$id`, and Ajv keeps every compiled schema in its own cache, keyed by the
 * schema OBJECT. A `tools/list` response is freshly parsed JSON, so each
 * re-list brings new objects with the same content: Ajv compiles them again
 * and keeps them all, for as long as the client lives.
 *
 * `McpProxyRegistry` keeps one client per import for the daemon's lifetime
 * and re-lists an HTTP import whenever its cached list is older than the TTL
 * (status, `tool_list`, an unknown tool name). On 2026-12-21 one import's
 * client held 139 MB in its Ajv cache after 8 h (heap snapshot of the local
 * daemon, dominator `McpProxyRegistry.clients -> Client._jsonSchemaValidator
 * -> AjvJsonSchemaValidator._ajv`).
 *
 * This wrapper keys compiled validators on the schema's content (its JSON
 * text), so a re-list with unchanged schemas compiles nothing. Distinct
 * schemas are capped: past `maxSchemas`, the inner validator (and its Ajv
 * cache) is replaced by a fresh one, which bounds memory even for a server
 * whose schemas change on every list.
 */
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv"
import type {
  JsonSchemaType,
  JsonSchemaValidator,
  jsonSchemaValidator,
} from "@modelcontextprotocol/sdk/validation/types.js"

/** Distinct schemas one client keeps compiled before starting over. */
export const DEFAULT_MAX_COMPILED_SCHEMAS = 2048

export interface ContentKeyedSchemaValidatorOptions {
  /** Distinct schemas kept before the cache (and the inner validator) is reset. */
  maxSchemas?: number
  /** Builds the validator that actually compiles. Default: the SDK's Ajv one. */
  createInner?: () => jsonSchemaValidator
}

export interface ContentKeyedSchemaValidator extends jsonSchemaValidator {
  /** Distinct schemas compiled since the last reset (diagnostics, tests). */
  readonly size: number
}

function schemaKey(schema: JsonSchemaType): string | undefined {
  try {
    return JSON.stringify(schema)
  } catch {
    return undefined
  }
}

export function createContentKeyedSchemaValidator(
  opts: ContentKeyedSchemaValidatorOptions = {},
): ContentKeyedSchemaValidator {
  const maxSchemas = Math.max(1, opts.maxSchemas ?? DEFAULT_MAX_COMPILED_SCHEMAS)
  const createInner = opts.createInner ?? (() => new AjvJsonSchemaValidator())
  let inner = createInner()
  const compiled = new Map<string, JsonSchemaValidator<unknown>>()
  return {
    get size() {
      return compiled.size
    },
    getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
      const key = schemaKey(schema)
      // Not serializable (a cycle): no stable key, compile it as the SDK would.
      if (key === undefined) return inner.getValidator<T>(schema)
      const hit = compiled.get(key)
      if (hit) return hit as JsonSchemaValidator<T>
      if (compiled.size >= maxSchemas) {
        compiled.clear()
        inner = createInner()
      }
      const validator = inner.getValidator<unknown>(schema)
      compiled.set(key, validator)
      return validator as JsonSchemaValidator<T>
    },
  }
}
