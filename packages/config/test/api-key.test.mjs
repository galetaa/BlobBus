import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { clientApiKey, formatApiKey, parseApiBearer } from '../dist/api-key.js'

test('The server accepts one BB credential encoding and existing client files retain the same 32-byte verifier', () => {
  const id = randomUUID(),
    bytes = randomBytes(32)
  const key = formatApiKey(id, bytes),
    old = id + '.' + bytes.toString('hex')
  assert.match(key, /^bbk_[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/)
  const parsed = parseApiBearer('Bearer ' + key)
  assert.equal(parsed.id, id)
  assert.deepEqual(parsed.digest, createHash('sha256').update(bytes).digest())
  assert.equal(clientApiKey(old), key)
  assert.equal(clientApiKey(key), key)
  const zeroKey = formatApiKey(id, Buffer.alloc(32))
  for (const invalid of [
    old,
    key + '=',
    key.slice(4),
    zeroKey.slice(0, -1) + 'B',
    key.replace('.', '/'),
    key + '.x',
  ]) {
    assert.equal(parseApiBearer('Bearer ' + invalid), null)
  }
  assert.equal(parseApiBearer(undefined), null)
  assert.throws(() => clientApiKey('invalid'), /INVALID_API_KEY/)
})
