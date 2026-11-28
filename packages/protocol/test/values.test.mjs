import { TextEncoder } from 'node:util'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  address,
  bytes32,
  deriveAppId,
  deriveStreamId,
  schemaIdFromExactBytes,
  uint64,
  uint256,
} from '../dist/index.js'

test('T-API-005 preserves full integer widths in decimal JSON', () => {
  for (const [validate, max] of [
    [uint64, (1n << 64n) - 1n],
    [uint256, (1n << 256n) - 1n],
  ]) {
    for (const n of [0n, 1n, 2n ** 53n + 1n, max])
      assert.equal(validate(n.toString()), n.toString())
    for (const value of [
      max + 1n,
      (max + 1n).toString(),
      1,
      0,
      null,
      '',
      '+1',
      '1.0',
      ' 1',
      '01',
      '-1',
      '0xff',
      '1e5',
      '١',
    ]) {
      assert.throws(() => validate(value), RangeError)
    }
  }
})

test('IDs use exact typed bytes', () => {
  assert.throws(() => address('0xabc'))
  assert.throws(() => bytes32('0x' + 'AB'.repeat(32)))
  const app = deriveAppId('demo.batch')
  assert.notEqual(
    deriveStreamId(app, 'jobs'),
    deriveStreamId(deriveAppId('demo.other'), 'jobs'),
  )
  assert.throws(() => deriveAppId('Demo.batch'))
  assert.throws(() => deriveStreamId(app, ''))
  const bytes = (s) => new TextEncoder().encode(s)
  assert.notEqual(
    schemaIdFromExactBytes(bytes('{}\n')),
    schemaIdFromExactBytes(bytes('{ }\n')),
  )
  for (const bad of [
    bytes('{}'),
    bytes('{}\r\n'),
    bytes('\ufeff{}\n'),
    Uint8Array.of(255, 10),
  ]) {
    assert.throws(() => schemaIdFromExactBytes(bad))
  }
})
