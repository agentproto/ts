import { describe, it, expect } from 'vitest';
import { andGet, asJsonObject, parseJsonObjectBody, toolName, tryParseJsonObject } from '../wire.js';

describe('wire boundary helpers', () => {
  it('parseJsonObjectBody keeps key order so a parsed body re-serializes unchanged', () => {
    const text = '{"model":"m","messages":[{"role":"user","content":"hi"}],"z":1,"a":2}';
    expect(JSON.stringify(parseJsonObjectBody(text))).toBe(text);
  });

  it('parseJsonObjectBody rejects valid JSON that is not an object', () => {
    for (const text of ['null', '[]', '5', '"s"']) {
      expect(() => parseJsonObjectBody(text)).toThrow('Request body must be a JSON object');
    }
  });

  it('parseJsonObjectBody rethrows the JSON.parse SyntaxError on invalid JSON', () => {
    expect(() => parseJsonObjectBody('{')).toThrow(SyntaxError);
  });

  it('asJsonObject accepts plain objects only', () => {
    expect(asJsonObject({ a: 1 })).toEqual({ a: 1 });
    expect(asJsonObject([1])).toBeUndefined();
    expect(asJsonObject(null)).toBeUndefined();
    expect(asJsonObject('x')).toBeUndefined();
  });

  it('tryParseJsonObject returns undefined for invalid JSON or a non-object', () => {
    expect(tryParseJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(tryParseJsonObject('nope')).toBeUndefined();
    expect(tryParseJsonObject('[1]')).toBeUndefined();
  });

  it('andGet mirrors `value && value[key]`', () => {
    expect(andGet(undefined, 'k')).toBeUndefined();
    expect(andGet(null, 'k')).toBeNull();
    expect(andGet(0, 'k')).toBe(0);
    expect(andGet({ k: 'v' }, 'k')).toBe('v');
    expect(andGet(['first'], '0')).toBe('first');
    expect(andGet(['first'], 'k')).toBeUndefined();
    expect(andGet('str', 'k')).toBeUndefined();
  });

  it('toolName reads either wire shape', () => {
    expect(toolName({ name: 'Bash' })).toBe('Bash');
    expect(toolName({ type: 'function', function: { name: 'Read' } })).toBe('Read');
    expect(toolName(null)).toBe('');
    expect(toolName({})).toBe('');
  });
});
