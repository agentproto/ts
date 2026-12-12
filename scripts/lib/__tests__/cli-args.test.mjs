import assert from 'node:assert/strict'
import { test } from 'node:test'

import { parseCliArgs } from '../cli-args.mjs'

const spec = {
  apply: { type: 'boolean' },
  only: { type: 'list' },
  otp: { type: 'string' },
  limit: { type: 'int' },
  file: { type: 'string', default: 'release.yml' },
  help: { type: 'boolean', alias: '-h' },
}

test('defaults when nothing is passed', () => {
  assert.deepEqual(parseCliArgs([], spec), { positionals: [], apply: false, only: null, otp: null, limit: null, file: 'release.yml', help: false })
})

test('space and equals forms, lists, ints, aliases, positionals', () => {
  const r = parseCliArgs(['--apply', '--only', 'a, b,,c', '--otp=123', '--limit', '3', '-h', 'extra'], spec)
  assert.equal(r.apply, true)
  assert.deepEqual(r.only, ['a', 'b', 'c'])
  assert.equal(r.otp, '123')
  assert.equal(r.limit, 3)
  assert.equal(r.help, true)
  assert.deepEqual(r.positionals, ['extra'])
})

test('errors: unknown flag, missing value, bad int, value on a boolean', () => {
  assert.throws(() => parseCliArgs(['--run'], spec), /unknown argument: --run/)
  assert.throws(() => parseCliArgs(['--otp'], spec), /--otp needs a value/)
  assert.throws(() => parseCliArgs(['--limit', 'x'], spec), /needs an integer/)
  assert.throws(() => parseCliArgs(['--apply=1'], spec), /takes no value/)
})
