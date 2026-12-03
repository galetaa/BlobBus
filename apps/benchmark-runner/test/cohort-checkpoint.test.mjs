import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { cohort } from '../dist/cohort.js'

const row = { id: 'checkpoint-lane', arrivalsPerSecond: '20', payloadBytes: 64, producerCount: 1 }
const args = [row, 17, 'zero80', 'cursor-test', 600]
const adversarial = { id: 'cursor-fault', base: row.id, duplicatePercent: 100, invalidSignaturePercent: 0,
  injections: [
    { kind: 'withhold-predecessor', offeredOrdinal: 1, releaseAfterMs: 180 },
    { kind: 'authorized-conflict', offeredOrdinal: 2 },
    { kind: 'max-size', offeredOrdinal: 3, payloadBytes: 200 },
  ] }
const boundary = { id: 'small-preload', producers: 1, perProducer: 6, preloadedEvents: 6,
  payloadBytesCycle: [31, 32, 129], cases: [] }
const digest = value => createHash('sha256').update(value).digest('hex')
const jsonl = rows => rows.map(row => JSON.stringify(row) + '\n').join('')

async function* prefix(rows) {
  const bytes = Buffer.from(jsonl(rows.filter(r => ['offered', 'preloaded'].includes(r.kind))))
  for (let at = 0; at < bytes.length; at += 113) yield bytes.subarray(at, at + 113)
}
async function suspend(options, trigger) {
  const prior = []
  let file
  const pause = { requested: () => trigger(prior), save: value => { file = value } }
  for await (const r of cohort(...args, { ...options, pause })) prior.push(r)
  assert.ok(file)
  assert.equal(prior[0].kind, 'manifest')
  assert.ok(prior.every(r => !['complete','preload-complete','stopped'].includes(r.kind)))
  return { prior, file }
}

for (const [label, opts, golden] of [
  ['regular', {}, '6b63d7e53831f4545e1e4540b605d908dd158c59acd7d45959075f44d9283728'],
  ['preloaded', { boundary }, '9bdaa8a3c43017accf9ff0bb2f8ef974b96290816a4a2d7e2f541dd73352bb2e'],
  ['adversarial', { adversarial }, '01ef04fd81637bc2d3a1d1ea92102210985eaa624a861c851b7f3db252cdd89e'],
]) {
  test('signed cohort resumes without duplicate or missing bytes: ' + label, async () => {
    const reference = await Array.fromAsync(cohort(...args, opts))
    // Digests measured from the preceding source commit.
    assert.equal(digest(jsonl(reference)), golden)
    const observed = []
    let resume
    let stopped = 0
    do {
      let calls = 0, file
      const pause = { requested: () => calls++ === 1, save: value => { file = value } }
      for await (const r of cohort(...args, { ...opts, resume, pause })) observed.push(r)
      resume = file ? { ...file, prefix: prefix(observed) } : undefined
      if (file) stopped++
    } while (resume)
    assert.ok(stopped > 1)
    assert.equal(jsonl(observed), jsonl(reference))
  })
}

test('withheld predecessor survives pause before any offered output; conflict and duplicate complete as a unit', async () => {
  let safePoints = 0
  const opts = { adversarial }
  const { prior, file } = await suspend(opts, () => ++safePoints === 2)
  assert.equal(prior.length, 1)
  const cut = JSON.parse(file.json)
  assert.equal(cut.pending.injection, 'RELEASE_WITHHELD')
  assert.equal(cut.rows, 0)
  assert.equal(cut.tips[0][2], cut.pending.envelope.expectedEventId)
  const rows = []
  let nextFile
  const pause = {
    requested: () => rows.some(r => r.ordinal === 2 && !r.injection),
    save: value => { nextFile = value },
  }
  for await (const r of cohort(...args, { ...opts, pause, resume: { ...file, prefix: prefix(prior) } })) rows.push(r)
  assert.deepEqual(rows.filter(r => r.ordinal === 2).map(r => r.injection), [undefined, 'AUTHORIZED_CONFLICT', 'DUPLICATE'])
  const observed = [...prior, ...rows]
  const suffix = await Array.fromAsync(cohort(...args, { ...opts, resume: { ...nextFile, prefix: prefix(observed) } }))
  assert.equal(digest(jsonl([...observed, ...suffix])), '01ef04fd81637bc2d3a1d1ea92102210985eaa624a861c851b7f3db252cdd89e')
})

test('incompatible identity, damaged checkpoint or wrong data prefix fail before the first restored row', async () => {
  const { prior, file } = await suspend({}, rows => rows.length === 2)
  const resume = { ...file, prefix: prefix(prior) }
  const failure = (opts, rx) => assert.rejects(cohort(...args, opts).next(), rx)
  await failure({ resume: { ...resume, prefix: [] } }, /COHORT_PREFIX_MISMATCH/)
  await failure({ resume: { ...resume, prefix: [Buffer.from('X\n')] } }, /COHORT_PREFIX_MISMATCH/)
  await failure({ resume: { ...resume, json: file.json + ' ' } }, /COHORT_CURSOR_HASH_MISMATCH/)
  await failure({ resume, adversarial }, /COHORT_CURSOR_INPUT_MISMATCH/)
  assert.equal((await cohort(...args, { resume: { ...resume, prefix: prefix(prior) } }).next()).value.ordinal, 2)
})
