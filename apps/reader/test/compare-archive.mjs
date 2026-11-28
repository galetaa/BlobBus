import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import process from 'node:process'
import { compareA2 } from './a2-proof.mjs'
const [mode, file] = process.argv.slice(2)
assert(
  file && ['capture', 'verify'].includes(mode),
  'use capture|verify <evidence.json>',
)
const read = async (file) => JSON.parse(await readFile(file, 'utf8'))
async function capture() {
  const dir = process.env.BB_DEVNET_DIR,
    bin = process.env.BB_MINIO_BIN
  const [publisher, direct, replay, objects] = await Promise.all(
    [
      'publisher-a2.json',
      'consumer-a2.json',
      'consumer-archive.json',
      'publisher-archive.json',
    ].map((f) => read(join(dir, f))),
  )
  const info = execFileSync('go', ['version', '-m', bin], {
    encoding: 'utf8',
  }).split('\n')
  const module = info
    .find((s) => s.trim().startsWith('mod\tgithub.com/minio/minio\t'))
    .trim()
    .split('\t')
  return {
    publisher,
    direct,
    replay,
    objects,
    storage: {
      provider: 'MinIO',
      module: module[2],
      moduleChecksum: module[3],
      binarySha256: createHash('sha256')
        .update(await readFile(bin))
        .digest('hex'),
    },
  }
}
function verify(p) {
  const { publisher, direct, replay, objects, storage } = p
  const summary = compareA2(publisher, direct, replay)
  assert.match(storage.module, /^v0\.0\.0-\d+-[a-f0-9]{12}$/)
  assert.match(storage.binarySha256, /^[a-f0-9]{64}$/)
  assert.equal(objects.length, publisher.transactions.length)
  assert(objects.some((o) => BigInt(o.attempts) >= 2n))
  assert(objects.every((o) => o.state === 'AVAILABLE' && o.verifiedAt))
  const fault = replay.archive
  if (publisher.relayReceipts) {
    const outage = fault.outage
    assert.equal(outage.inbox, 0)
    assert.equal(outage.received, 0)
    assert.equal(outage.archiveHttp503.length, 2)
    assert(outage.archiveHttp503.every((n) => n > 0))
    assert.equal(outage.bounds.length, 6)
    assert.deepEqual(
      outage.bounds.map((cp) => cp.checkpointId).sort(),
      direct.checkpoints.map((cp) => cp.checkpoint_id).sort(),
    )
    for (const bound of outage.bounds) {
      assert.equal(bound.verifiedThroughSequence, '0')
      assert.equal(bound.evidenceState, 'FINALIZED_UNRESOLVED')
      assert.deepEqual(bound.missingPositionRanges, [
        { firstSequence: '1', lastSequence: '10' },
      ])
    }
    for (const pub of direct.publications) {
      const sources = outage.publications.filter(
        (p) => p.tx_hash === pub.tx_hash,
      )
      assert(
        sources.every(
          (p) =>
            p.outcome === 'UNAVAILABLE' && p.availability === 'UNAVAILABLE',
        ),
      )
      assert.deepEqual(
        sources.map((p) => p.source_id),
        ['a2-independent', 'archive/s3', 'archive/secondary'],
      )
    }
    assert.deepEqual(direct.checkpoints, replay.checkpoints)
  }
  assert.equal(fault.corrupt.availability, 'CORRUPT')
  assert.equal(fault.corrupt.records, '0')
  assert(fault.sidecarHttp410 >= replay.publications.length)
  assert.equal(fault.writes.length, replay.publications.length)
  assert(fault.writes.every((w) => w.state === 'AVAILABLE'))
  assert.equal(replay.publications.length, direct.publications.length)
  for (const pub of replay.publications) {
    const original = direct.publications.find((p) => p.tx_hash === pub.tx_hash)
    assert(original)
    for (const field of [
      'block_hash',
      'tx_hash',
      'number',
      'batch_hash',
      'blob_bytes',
      'batch_bytes',
      'record_count',
    ])
      assert.equal(pub[field], original[field])
    for (const field of ['commitment', 'proof', 'versionedHash'])
      assert.equal(pub.proof[field], original.proof[field])
    assert.equal(pub.proof.source, 'archive')
    assert.equal(pub.blob_bytes, 131072)
    assert(BigInt(replay.anchor.finalized_number) >= BigInt(pub.number))
    assert(objects.some((o) => o.sha256 === pub.proof.sha256))
    const obs = fault.observations.filter((o) => o.tx_hash === pub.tx_hash)
    const ok = obs.find(
      (o) => o.source_id === 'archive/s3' && o.outcome === 'AVAILABLE',
    )
    assert.equal(ok.observed_sha256, pub.proof.sha256)
    assert(
      obs.some(
        (o) =>
          o.generation === ok.generation &&
          o.source_order < ok.source_order &&
          o.outcome === 'UNAVAILABLE',
      ),
    )
  }
  const bad = fault.observations.find((o) => o.reason === 'ARCHIVE_CORRUPT')
  assert.match(bad.observed_sha256, /^[a-f0-9]{64}$/)
  assert.equal(bad.observed_sha256, fault.corrupt.corrupted_sha256)
  const good = fault.observations.find(
    (o) =>
      o.tx_hash === bad.tx_hash &&
      o.outcome === 'AVAILABLE' &&
      BigInt(o.generation) > BigInt(bad.generation),
  )
  assert.notEqual(good.observed_sha256, bad.observed_sha256)
  return summary
}
const report = mode === 'capture' ? await capture() : await read(file)
const summary = verify(report)
if (mode === 'capture')
  await writeFile(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
process.stdout.write(JSON.stringify(summary) + '\n')
