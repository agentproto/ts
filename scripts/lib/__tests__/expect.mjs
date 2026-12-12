// Minimal expect() over node:assert for the node:test files in this folder.
// These files used to import "vitest", which no runner ever launched for them.
import assert from "node:assert/strict"

export function expect(actual) {
  return {
    toBe: (v) => assert.equal(actual, v),
    toEqual: (v) => assert.deepEqual(actual, v),
    toContain: (s) => assert.ok(actual.includes(s), `expected ${JSON.stringify(actual)} to contain ${JSON.stringify(s)}`),
    not: {
      toContain: (s) => assert.ok(!actual.includes(s), `expected ${JSON.stringify(actual)} not to contain ${JSON.stringify(s)}`),
    },
  }
}
