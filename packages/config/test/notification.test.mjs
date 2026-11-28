import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { Readable } from 'node:stream'
import test from 'node:test'
import { notificationFrames } from '../dist/notification.js'

const data = {
  eventId: '0x' + 'bc'.repeat(32),
  revision: '9007199254740993',
  occurredAt: '2026-11-28T12:00:00.000Z',
}
const frame = (metadata, kind = 'event_changed') =>
  'id: abc\nevent: ' + kind + '\ndata: ' + JSON.stringify(metadata) + '\n\n'
const parse = (chunks) =>
  Array.fromAsync(notificationFrames(Readable.toWeb(Readable.from(chunks))))

test('Decode split UTF-8 and CRLF while preserving complete ordered hints', async () => {
  const bytes = Buffer.from(
    (': связь\n\n' + frame(data)).replaceAll('\n', '\r\n'),
  )
  assert.deepEqual(
    await parse(Array.from(bytes, (byte) => Buffer.from([byte]))),
    [null, { id: 'abc', kind: 'event_changed', data }],
  )
})

test('Reject private fields, mismatched references, unknown kinds and incomplete or oversized frames', async () => {
  for (const invalid of [
    frame({ ...data, payload: '0xff' }),
    frame({ ...data, leaseToken: 'forbidden' }),
    frame(data, 'operation_changed'),
    frame(data, 'unrecognized'),
    frame({ ...data, revision: 2 }),
    frame(data).slice(0, -1),
    ': ' + 'a'.repeat(2048) + '\n\n',
    Buffer.from([0xff]),
  ])
    await assert.rejects(parse([Buffer.from(invalid)]))
})
