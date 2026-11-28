import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function checkPublication({
  db,
  admin,
  ctx,
  base,
  page,
  known,
  finalized,
  valid,
  orphanPublicationId,
  envelope,
  retain,
  keyId,
  upstream,
  bearer,
  evidence,
}) {
  const read = async (id) => {
    const r = await page.request.get(base + '/bff/v1/publications/' + id)
    assert.equal(r.status(), 200, JSON.stringify(await r.json()))
    return r.json()
  }
  assert.equal((await read(orphanPublicationId)).chainState, 'ORPHANED')
  const block = Buffer.from(finalized.slice(2), 'hex')
  const commitment = '0x' + '38'.repeat(48)
  const versionedHash =
    '0x01' +
    createHash('sha256')
      .update(Buffer.from(commitment.slice(2), 'hex'))
      .digest('hex')
      .slice(2)
  async function diagnostic(index, direct, availability, structure, reason) {
    const id = randomUUID()
    await db.query(
      `INSERT INTO reader.publications(id,context_id,chain_id,block_hash,tx_hash,transaction_index,log_index,transport,publisher,topics,log_data,advertised,receipt_status,direct_call)
      SELECT $1,context_id,chain_id,block_hash,$2,transaction_index,$3,'BLOB',publisher,'{}','',jsonb_build_object('versionedHash',$6::text),true,$4 FROM reader.publications WHERE id=$5`,
      [
        id,
        Buffer.alloc(32, index),
        String(index),
        direct,
        valid.publicationId,
        versionedHash,
      ],
    )
    await db.query(
      'INSERT INTO reader.publication_contents(publication_id,availability,structure_status) VALUES($1,$2,$3)',
      [id, availability, structure],
    )
    await db.query(
      'INSERT INTO reader.retrieval_jobs(publication_id,state,generation,last_reason) VALUES($1,$2,22,$3)',
      [id, direct ? (structure ? 'DONE' : 'RETRY') : 'UNSUPPORTED', reason],
    )
    return id
  }
  const corrupt = await diagnostic(
    211,
    true,
    'CORRUPT',
    null,
    'ARCHIVE_CORRUPT',
  )
  const unsupported = await diagnostic(
    212,
    false,
    'UNKNOWN',
    null,
    'UNSUPPORTED_INTERNAL_CALL',
  )
  const unavailable = await diagnostic(
    213,
    true,
    'UNAVAILABLE',
    null,
    'SIDECAR_UNAVAILABLE',
  )
  const invalid = await diagnostic(
    214,
    true,
    'AVAILABLE',
    'STRUCTURE_INVALID',
    null,
  )
  const mixed = await diagnostic(
    215,
    true,
    'AVAILABLE',
    'PARTIALLY_VALID',
    null,
  )
  await db.query(
    `UPDATE reader.publication_contents SET verified_at=clock_timestamp(),verification_evidence=$2
    WHERE publication_id=$1`,
    [
      mixed,
      {
        versionedHash,
        commitment,
        slot: '9007199254740993',
        blockBlobIndex: '0',
        internal: 'TEST_DEBUG_SENTINEL',
      },
    ],
  )
  await db.query(
    `INSERT INTO reader.archive_jobs(content_id,context_id,state,attempts,last_reason)
    VALUES($1,$2,'RETRY',1,'ARCHIVE_UNAVAILABLE')`,
    [mixed, ctx],
  )
  const archiveRetry = await read(mixed)
  assert.equal(archiveRetry.archiveCopy.state, 'RETRY')
  assert.equal(archiveRetry.availability, 'AVAILABLE')
  assert.equal(archiveRetry.verifiedKzg.slot, '9007199254740993')
  assert.equal(archiveRetry.verifiedKzg.commitment, commitment)
  assert(!JSON.stringify(archiveRetry).includes('TEST_DEBUG_SENTINEL'))
  const list = async () =>
    (await page.request.get(base + '/bff/v1/retrieval-issues')).json()
  assert.equal(
    (await list()).items.find((i) => i.publicationId === mixed).archiveState,
    'RETRY',
  )
  await db.query(
    `UPDATE reader.archive_jobs SET state='AVAILABLE',attempts=2,last_reason=NULL,
    verified_at=clock_timestamp(),object_sha256=$2 WHERE content_id=$1`,
    [mixed, block],
  )
  assert(!(await list()).items.some((i) => i.publicationId === mixed))
  const different = await retain(
    db,
    ctx,
    Buffer.from('{"hidden":"TEST_SCOPE_ONLY"}'),
    95,
    known.id,
    3,
  )
  for (const [index, id, result] of [
    [0, known.id, 'VALID'],
    [1, different.id, 'INVALID_SCHEMA'],
  ])
    await db.query(
      `INSERT INTO reader.event_occurrences(publication_id,record_index,context_id,event_id,signature_id,record_result,authentic_authorized)
      SELECT $1,$2,s.context_id,s.event_id,s.id,$3,true FROM reader.event_signatures s WHERE s.context_id=$4 AND s.event_id=$5 LIMIT 1`,
      [mixed, index, result, ctx, Buffer.from(id.slice(2), 'hex')],
    )
  const before = await db.query(
    'SELECT * FROM reader.retrieval_jobs WHERE publication_id=$1',
    [corrupt],
  )
  await db.query(
    `INSERT INTO reader.retrieval_observations(publication_id,generation,source_order,source_id,outcome,reason,observed_sha256)
    SELECT $1,g,0,'archive/s3','CORRUPT','ARCHIVE_CORRUPT',$2 FROM generate_series(1,22) g`,
    [corrupt, block],
  )
  const scoped = await read(mixed)
  assert.equal(scoped.archiveCopy.objectSha256, block.toString('hex'))
  assert.equal(scoped.batchStatus, 'PARTIALLY_VALID')
  assert.deepEqual(
    scoped.records.map((r) => r.eventId),
    [known.id],
  )
  assert(!JSON.stringify(scoped).includes(different.id))
  await admin.query(
    "INSERT INTO control.principal_grants VALUES($1,$2,'events:read',$3,$4,3) ON CONFLICT DO NOTHING",
    [
      keyId,
      Buffer.from(valid.appId.slice(2), 'hex'),
      Buffer.from(envelope.producer.slice(2), 'hex'),
      envelope.producerEpoch,
    ],
  )
  const expanded = await read(mixed)
  assert.deepEqual(
    expanded.records.map((r) => r.result),
    ['VALID', 'INVALID_SCHEMA'],
  )
  assert.equal((await read(invalid)).batchStatus, 'STRUCTURE_INVALID')
  assert.equal(
    (await read(unsupported)).retrieval.reason,
    'UNSUPPORTED_INTERNAL_CALL',
  )
  assert.equal((await read(unavailable)).availability, 'UNAVAILABLE')
  await page.goto(base + '/events')
  await page.getByRole('link', { name: 'Архив и получение данных' }).click()
  await page
    .getByRole('link', { name: 'Блок 42 · BLOB · CORRUPT', exact: true })
    .click()
  await page.getByText('Показаны последние 20 наблюдений.').waitFor()
  assert(
    await page.evaluate(
      () =>
        globalThis.document.documentElement.scrollWidth <=
        globalThis.innerWidth,
    ),
  )
  const broken = await read(corrupt)
  assert.equal(broken.verificationPending, true)
  assert.equal(broken.availability, 'CORRUPT')
  assert.equal(broken.announcedVersionedHash, versionedHash)
  assert(!Object.hasOwn(broken, 'verifiedKzg'))
  assert(!Object.hasOwn(broken, 'batchStatus'))
  assert.equal(broken.observationsTruncated, true)
  assert.deepEqual(
    broken.observations.map((o) => o.generation),
    Array.from({ length: 20 }, (_, i) => String(22 - i)),
  )
  const after = await db.query(
    'SELECT * FROM reader.retrieval_jobs WHERE publication_id=$1',
    [corrupt],
  )
  assert.deepEqual(after.rows, before.rows)
  const upstreamPath = upstream + '/v1/publications/' + corrupt
  assert.equal((await globalThis.fetch(upstreamPath)).status, 401)
  assert.equal(
    (
      await globalThis.fetch(upstreamPath + '?payload=true', {
        headers: { authorization: 'Bearer ' + bearer },
      })
    ).status,
    400,
  )
  assert.equal(
    (
      await page.request.get(base + '/bff/v1/publications/' + randomUUID())
    ).status(),
    404,
  )
  if (evidence) {
    await mkdir(evidence, { recursive: true })
    await page
      .getByRole('heading', { name: 'Получение данных', exact: true })
      .scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(evidence, 'publication-retrieval.png') })
    await writeFile(
      join(evidence, 'publication-read.json'),
      JSON.stringify(
        {
          source: 'LOCAL_POSTGRESQL_READER_BFF_CHROMIUM',
          valid,
          archiveRetry,
          scoped,
          expanded,
          broken,
          readingPreservedJob: true,
        },
        null,
        2,
      ) + '\n',
    )
  }
}
