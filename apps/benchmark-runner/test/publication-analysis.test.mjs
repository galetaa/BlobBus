import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import { readCoreAnalysis } from '../dist/core-analysis.js'
import { verifyPublication } from '../test-support/verify-publication.mjs'

test('historical transport reports match signed BB-1 bytes and reject an altered journal', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bb-publication-check-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await cp(
    fileURLToPath(
      new URL(
        '../../../infra/evidence/benchmark-core/W1-01/medium/1/',
        import.meta.url,
      ),
    ),
    dir,
    { recursive: true },
  )
  const sha = 'e46ac27e4d6e620c38ee3883e2131488c4ac4dc356fa1a62f6d772b3fc3d6e24'
  await assert.rejects(readCoreAnalysis(dir, '0'.repeat(64)), /Invalid source/)
  const report = await readCoreAnalysis(dir, sha)
  assert.equal((await verifyPublication(report, dir)).verified, true)
  const b7 = report.policies.find((p) => p.preset === 'blobbus_v1').publication
  assert.ok(b7.producers.some((p) => p.drrUnclassifiedBytes > 0))
  assert.ok(
    b7.producers.every(
      (p) => p.drrReservedBytes === 0 && p.drrRemainderBytes === 0,
    ),
  )
  const signed = join(dir, 'blobbus_v1.jsonl.gz')
  const body = gunzipSync(await readFile(signed)).toString()
  // Recompress identical semantic rows. The release commits exact gzip bytes.
  const alternative = gzipSync(body, { level: 1 })
  const file = JSON.parse(await readFile(join(dir, 'result.json'))).files.find(
    (f) => f.file === 'blobbus_v1.jsonl.gz',
  )
  assert.notEqual(
    createHash('sha256').update(alternative).digest('hex'),
    file.sha256,
  )
  await writeFile(signed, alternative)
  await assert.rejects(readCoreAnalysis(dir, sha), /Journal digest mismatch/)
})
