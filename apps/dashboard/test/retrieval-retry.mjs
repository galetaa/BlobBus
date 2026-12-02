import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { verifyEnvelope } from '@blobbus/config'
import {
  createElectraSidecar,
  registryBatch,
} from '../../../packages/chain/dist/index.js'
import { verifyNext } from '../../reader/dist/verifier-store.js'

export async function recoveryFixture(manifest, envelope) {
  const { event } = await verifyEnvelope(envelope, manifest)
  const batch = registryBatch(event.context, [event])
  const { sidecar, versionedHash } = createElectraSidecar(batch, 'electra')
  return {
    sidecar,
    versionedHash,
    commitment: sidecar.commitment,
    input: batch.blobCalldata,
    advertised: {
      appId: manifest.appId,
      codecVersion: 1,
      byteLength: batch.byteLength,
      messageCount: 1,
      blobIndex: 0,
      versionedHash,
    },
  }
}

export async function checkRetrievalRetry({
  course,
  fixture,
  targets,
  operator,
  viewer,
  base,
  reader,
  db,
  admin,
  ctx,
  manifest,
  evidence,
  controlKey,
}) {
  const { corrupt, unavailable, invalid, unsupported } = targets
  const endpoint = (id) => '/bff/v1/publications/' + id + '/retrieval-retries'
  const body = {
    source: 'network',
    reason: 'Получить и проверить копию из сети',
  }
  const session = async (page) =>
    (await page.request.get(base + '/bff/v1/auth/session')).json()
  const owner = await session(operator),
    spectator = await session(viewer)
  const post = (page, csrf, id, data, key = randomUUID()) =>
    page.request.post(base + endpoint(id), {
      data,
      headers: { origin: base, 'x-csrf-token': csrf, 'idempotency-key': key },
    })
  const reject = async (request, status, code) => {
    const response = await request
    assert.equal(response.status(), status, await response.text())
    if (code) assert.equal((await response.json()).error.code, code)
  }
  const pathname = '/events/publication/' + corrupt
  await viewer.goto(base + pathname)
  await viewer.getByRole('heading', { name: 'Публикация в сети' }).waitFor()
  assert.equal(await viewer.getByLabel('Причина запроса').count(), 0)
  await reject(
    post(viewer, spectator.csrfToken, corrupt, body),
    403,
    'SCOPE_DENIED',
  )
  await reject(post(operator, '', corrupt, body), 403)
  await reject(
    post(operator, owner.csrfToken, corrupt, {
      ...body,
      actorId: owner.userId,
    }),
    400,
    'INVALID_REQUEST',
  )
  await reject(
    post(operator, owner.csrfToken, corrupt, {
      ...body,
      source: 'archive/secondary',
    }),
    422,
    'SOURCE_NOT_CONFIGURED',
  )
  await reject(
    post(operator, owner.csrfToken, invalid, body),
    409,
    'RETRIEVAL_NOT_ELIGIBLE',
  )
  await reject(
    post(operator, owner.csrfToken, unsupported, body),
    409,
    'RETRIEVAL_NOT_ELIGIBLE',
  )
  const downstream =
    '/v1/control/publications/' + corrupt + '/retrieval-retries'
  assert.equal(
    (
      await reader.inject({
        url: downstream,
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + controlKey,
          'idempotency-key': randomUUID(),
        },
        payload: body,
      })
    ).statusCode,
    401,
  )

  const events = async () =>
    (
      await db.query(
        'SELECT generation,outcome,source_id,reason,observed_sha256 FROM reader.retrieval_observations WHERE publication_id=$1 ORDER BY generation,source_order',
        [corrupt],
      )
    ).rows
  const before = await events()
  await operator.goto(base + pathname)
  await operator.getByLabel('Источник данных').selectOption('network')
  await operator.getByLabel('Причина запроса').fill(body.reason)
  await operator
    .getByRole('button', { name: 'Проверить независимую копию' })
    .click()
  let lost, key
  const pattern = '**' + endpoint(corrupt)
  await operator.route(
    pattern,
    async (route) => {
      key = route.request().headers()['idempotency-key']
      const response = await route.fetch()
      assert.equal(response.status(), 202, await response.text())
      lost = await response.json()
      await route.abort('failed')
    },
    { times: 1 },
  )
  await operator.getByRole('button', { name: 'Подтвердить получение' }).click()
  await operator.getByText('Ответ потерян. Повторите исходную команду, чтобы узнать результат.', { exact: true }).waitFor()
  await operator.reload()
  const repeated = operator.waitForResponse(
    (r) =>
      r.url().endsWith(endpoint(corrupt)) && r.request().method() === 'POST',
  )
  await operator
    .getByRole('button', { name: 'Проверить исходную команду' })
    .click()
  const replay = await repeated
  assert.equal(replay.status(), 202)
  assert.equal(replay.request().headers()['idempotency-key'], key)
  assert.deepEqual(replay.request().postDataJSON(), body)
  assert.deepEqual(await replay.json(), lost)
  assert.equal(replay.headers().location, lost.statusUrl)
  for (const [id, change, err] of [
    [unavailable, body, 'IDEMPOTENCY_KEY_REUSED'],
    [corrupt, { ...body, reason: 'Другой запрос' }, 'IDEMPOTENCY_KEY_REUSED'],
  ])
    await reject(post(operator, owner.csrfToken, id, change, key), 409, err)
  await reject(
    post(operator, owner.csrfToken, corrupt, body),
    409,
    'RETRIEVAL_RETRY_PENDING',
  )
  const readOp = async (op) =>
    (await operator.request.get(base + op.statusUrl)).json()
  assert.equal((await readOp(lost)).status, 'PENDING')
  await reject(viewer.request.get(base + lost.statusUrl), 403, 'SCOPE_DENIED')

  const actorToken = async (role, appId, scopes) => {
    const actor = randomUUID()
    const token = randomBytes(32)
    await admin.query(
      `INSERT INTO control.users(id,login,normalized_login,display_name,password_hash,password_parameters,role,status,app_ids,scopes)
      VALUES($1,$1::uuid::text,$1::uuid::text,'Test actor','test','{}',$2,'ACTIVE',ARRAY[$3::control.bb_bytes32],$4)`,
      [actor, role, Buffer.from(appId.slice(2), 'hex'), scopes],
    )
    await admin.query(
      `INSERT INTO control.sessions(token_digest,user_id,auth_revision,csrf_digest,idle_expires_at,absolute_expires_at)
      SELECT $1,id,auth_revision,$2,now()+interval '10 minutes',now()+interval '20 minutes' FROM control.users WHERE id=$3`,
      [createHash('sha256').update(token).digest(), randomBytes(32), actor],
    )
    return { actor, token: token.toString('base64url') }
  }
  const scopedOperator = await actorToken('operator', manifest.appId, [])
  const auditor = await actorToken('viewer', manifest.appId, [
    'operations:read',
  ])
  const otherApp = await actorToken('operator', '0x' + 'ef'.repeat(32), [
    'operations:read',
  ])
  const getDirect = (actor) =>
    reader.inject({
      url: '/v1/control/operations/' + lost.operationId,
      headers: {
        authorization: 'Bearer ' + controlKey,
        'x-bb-session': actor.token,
      },
    })
  assert.equal((await getDirect(scopedOperator)).statusCode, 404)
  assert.equal((await getDirect(auditor)).statusCode, 200)
  assert.equal((await getDirect(otherApp)).statusCode, 403)
  const postDirect = (actor, id) =>
    reader.inject({
      method: 'POST',
      url: '/v1/control/publications/' + id + '/retrieval-retries',
      headers: {
        authorization: 'Bearer ' + controlKey,
        'x-bb-session': actor.token,
        'idempotency-key': randomUUID(),
      },
      payload: body,
    })
  assert.equal((await postDirect(auditor, unavailable)).statusCode, 403)
  const otherOp = await postDirect(scopedOperator, unavailable)
  assert.equal(otherOp.statusCode, 202, otherOp.body)
  // An orphaned pending publication must terminate without changing its evidence or the finalized block.
  const altBlock = randomBytes(32)
  const altPub = randomUUID()
  await admin.query(
    `INSERT INTO reader.chain_blocks(chain_id,block_hash,number,parent_hash,timestamp,source_id,canonical,finalized)
    SELECT chain_id,$2,number+1,block_hash,timestamp+6,'fork-test',true,false FROM reader.chain_blocks
    WHERE chain_id=(SELECT chain_id FROM reader.publications WHERE id=$1) AND canonical ORDER BY number DESC LIMIT 1`,
    [unavailable, altBlock],
  )
  await admin.query(
    `INSERT INTO reader.publications(id,context_id,chain_id,block_hash,tx_hash,transaction_index,log_index,transport,publisher,topics,log_data,advertised,receipt_status,direct_call)
    SELECT $2,context_id,chain_id,$3,tx_hash,transaction_index,log_index,transport,publisher,topics,log_data,advertised,true,true FROM reader.publications WHERE id=$1`,
    [unavailable, altPub, altBlock],
  )
  await db.query(
    "INSERT INTO reader.publication_contents(publication_id,availability) VALUES($1,'UNAVAILABLE')",
    [altPub],
  )
  await db.query(
    "INSERT INTO reader.retrieval_jobs(publication_id,state) VALUES($1,'RETRY')",
    [altPub],
  )
  const orphaned = await postDirect(scopedOperator, altPub)
  assert.equal(orphaned.statusCode, 202)
  await db.query(
    'UPDATE reader.chain_blocks SET canonical=false WHERE chain_id=$1 AND block_hash=$2',
    [String(manifest.domain.chainId), altBlock],
  )
  await reject(
    operator.request.get(
      base + '/bff/v1/retrieval-operations/' + orphaned.json().operationId,
    ),
    404,
    'NOT_FOUND',
  )
  const inspectDirect = (id) =>
    reader.inject({
      url: '/v1/control/operations/' + id,
      headers: {
        authorization: 'Bearer ' + controlKey,
        'x-bb-session': auditor.token,
      },
    })
  assert.equal(
    (await inspectDirect(orphaned.json().operationId)).json().error,
    'PUBLICATION_ORPHANED',
  )
  // Eligibility and status are independently rechecked at admission and when reading the operation.
  await admin.query("UPDATE control.users SET status='DISABLED' WHERE id=$1", [
    scopedOperator.actor,
  ])
  assert.equal((await getDirect(scopedOperator)).statusCode, 401)
  await admin.query(
    "UPDATE reader.retrieval_retries SET submitted_at=now()-interval '6 minutes',expires_at=now()-interval '1 second' WHERE id=$1",
    [otherOp.json().operationId],
  )
  assert.equal(
    (await inspectDirect(otherOp.json().operationId)).json().error,
    'RETRIEVAL_EXPIRED',
  )
  const detail = async () =>
    (
      await operator.request.get(base + '/bff/v1/publications/' + corrupt)
    ).json()
  const pub = await detail()
  const tx = {
    hash: pub.transactionHash,
    from: pub.publisher,
    to: manifest.domain.verifyingContract,
    input: fixture.input,
    blockHash: pub.blockHash,
    blockNumber: '0x2a',
    transactionIndex: '0x0',
    blobVersionedHashes: [fixture.versionedHash],
  }
  const rpc = async (method) => {
    if (method === 'eth_getTransactionByHash') return tx
    assert.equal(method, 'eth_getBlockByHash')
    return {
      hash: tx.blockHash,
      number: '0x2a',
      parentHash: '0x' + '00'.repeat(32),
      timestamp: '0x64',
      transactions: [tx],
    }
  }
  let onSidecar = async () => {},
    archiveReads = 0
  let suppliedBlob = fixture.sidecar.blob,
    suppliedProof = fixture.sidecar.proof
  const beacon = async (path) => {
    if (path === '/eth/v1/beacon/genesis')
      return { data: { genesis_time: '4' } }
    if (path === '/eth/v1/config/spec')
      return { data: { SECONDS_PER_SLOT: '6' } }
    if (path === '/eth/v2/beacon/blocks/16')
      return {
        version: 'electra',
        data: {
          message: {
            slot: '16',
            body: {
              execution_payload: { block_hash: tx.blockHash },
              blob_kzg_commitments: [fixture.commitment],
            },
          },
        },
      }
    assert.equal(path, '/eth/v1/beacon/blob_sidecars/16?indices=0')
    await onSidecar()
    return {
      data: [
        {
          index: '0',
          blob: suppliedBlob,
          kzg_commitment: fixture.commitment,
          kzg_proof: suppliedProof,
        },
      ],
    }
  }
  const verify = () =>
    verifyNext(db, ctx, manifest, rpc, beacon, 'qualified-test-el-cl', [
      {
        name: 'archive/s3',
        client: {
          getBlob() {
            archiveReads++
            throw Error('UNEXPECTED_ARCHIVE')
          },
        },
      },
      { name: 'network' },
    ])
  // Expire the command after the source is queried. A valid observation survives without applying the expired operation.
  onSidecar = async () => {
    assert.equal((await readOp(lost)).status, 'RUNNING')
    await admin.query(
      "UPDATE reader.retrieval_retries SET submitted_at=now()-interval '6 minutes',expires_at=now()-interval '1 second' WHERE id=$1",
      [lost.operationId],
    )
  }
  assert.equal((await verify()).state, 'RETRIEVAL_EXPIRED')
  const expired = await readOp(lost)
  assert.equal(expired.status, 'FAILED')
  assert.equal(expired.error, 'RETRIEVAL_EXPIRED')
  assert.equal((await detail()).availability, 'CORRUPT')
  assert.equal((await events()).at(-1).outcome, 'AVAILABLE')
  onSidecar = async () => {}
  const corruptBytes = Buffer.from(fixture.sidecar.blob.slice(2), 'hex')
  corruptBytes[corruptBytes.length - 1] ^= 1
  suppliedBlob = '0x' + corruptBytes.toString('hex')
  const sha256 = createHash('sha256').update(corruptBytes).digest('hex')
  const quarantined = []
  for (const proof of [fixture.sidecar.proof, '0x' + '00'.repeat(48)]) {
    suppliedProof = proof
    const command = await post(operator, owner.csrfToken, corrupt, body)
    assert.equal(command.status(), 202)
    assert.equal((await verify()).state, 'CORRUPT')
    const op = await readOp(await command.json())
    assert.equal(op.error, 'INVALID_BLOB_PROOF')
    const metadata = await detail()
    assert.equal(metadata.verifiedKzg, undefined)
    assert.equal(metadata.availability, 'CORRUPT')
    const row = metadata.observations.find(
      (o) => o.generation === op.generation,
    )
    assert.equal(row.quarantine.kind, 'BLOB')
    assert.equal(row.sha256, sha256)
    assert(!JSON.stringify(metadata).includes(suppliedBlob.slice(0, 256)))
    assert(!Object.hasOwn(row, 'raw_bytes'))
    quarantined.push(row)
  }
  assert.equal(quarantined[0].quarantine.id, quarantined[1].quarantine.id)
  const objectId = quarantined[0].quarantine.id
  const stored = await admin.query(
    'SELECT raw_bytes,kind FROM reader.quarantine_objects WHERE id=$1',
    [objectId],
  )
  assert.deepEqual(stored.rows[0].raw_bytes, corruptBytes)
  const witness = await admin.query(
    'SELECT supplied_proof,beacon_commitment FROM reader.retrieval_observations WHERE quarantine_id=$1 ORDER BY generation',
    [objectId],
  )
  assert.deepEqual(
    witness.rows.map((r) => r.supplied_proof.toString('hex')),
    [fixture.sidecar.proof.slice(2), '00'.repeat(48)],
  )
  assert(
    witness.rows.every(
      (r) =>
        r.beacon_commitment.toString('hex') === fixture.commitment.slice(2),
    ),
  )
  await assert.rejects(
    db.query('SELECT raw_bytes FROM reader.quarantine_objects WHERE id=$1', [
      objectId,
    ]),
    (e) => e.code === '42501',
  )
  await assert.rejects(
    db.query("UPDATE reader.quarantine_objects SET raw_bytes='' WHERE id=$1", [
      objectId,
    ]),
    (e) => e.code === '42501',
  )
  suppliedBlob = fixture.sidecar.blob
  suppliedProof = fixture.sidecar.proof
  const secondKey = randomUUID()
  const concurrent = await Promise.all(
    Array.from({ length: 3 }, () =>
      post(operator, owner.csrfToken, corrupt, body, secondKey),
    ),
  )
  for (const r of concurrent) assert.equal(r.status(), 202, await r.text())
  const queued = await concurrent[0].json()
  for (const r of concurrent) assert.deepEqual(await r.json(), queued)
  // Inject a transactional failure at the last write, after records and the observation were staged.
  await admin.query(`CREATE FUNCTION reader.test_fail_retry_completion() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.result IS NOT NULL THEN RAISE EXCEPTION 'TEST_TERMINAL_WRITE_FAILURE'; END IF; RETURN NEW; END $$`)
  await admin.query(
    'CREATE TRIGGER test_retry_completion BEFORE UPDATE ON reader.retrieval_retries FOR EACH ROW EXECUTE FUNCTION reader.test_fail_retry_completion()',
  )
  await assert.rejects(verify, /TEST_TERMINAL_WRITE_FAILURE/)
  assert.equal((await detail()).availability, 'CORRUPT')
  assert.equal((await readOp(queued)).status, 'RUNNING')
  assert.equal((await events()).length, before.length + 3)
  await admin.query(
    'DROP TRIGGER test_retry_completion ON reader.retrieval_retries',
  )
  await admin.query(
    "UPDATE reader.retrieval_jobs SET lease_until=now()-interval '1 second' WHERE publication_id=$1",
    [corrupt],
  )
  assert.equal((await verify()).state, 'VALID')
  const succeeded = await readOp(queued)
  assert.equal(succeeded.status, 'SUCCEEDED')
  assert.equal(succeeded.result.outcome, 'RETRIEVED')
  assert.equal(succeeded.result.batchStatus, 'VALID')
  const terminal = await post(
    operator,
    owner.csrfToken,
    corrupt,
    body,
    secondKey,
  )
  assert.equal(terminal.status(), 200)
  assert.deepEqual(await terminal.json(), succeeded)
  const after = await events()
  assert.deepEqual(after.slice(0, before.length), before)
  assert.equal(after.length, before.length + 4)
  assert.equal(archiveReads, 0)
  assert.equal((await detail()).verifiedKzg.commitment, fixture.commitment)
  await assert.rejects(
    db.query(
      "UPDATE reader.retrieval_retries SET error_code='OVERWRITE' WHERE id=$1",
      [queued.operationId],
    ),
    /IMMUTABLE/,
  )
  await operator.getByText(/Причина завершения · RETRIEVAL_EXPIRED/).waitFor()
  await operator.getByRole('button', { name: 'Обновить сведения' }).click()
  await operator
    .getByText('Проверенный KZG commitment', { exact: true })
    .waitFor()
  await operator
    .getByText('Карантин · BLOB', { exact: false })
    .first()
    .waitFor()
  await course.step(
    'SC-026',
    'owner',
    operator.getByText('Проверенный KZG commitment', { exact: true }),
    'После управляемого повтора reader проверил KZG, исход повреждённого получения сохранился в истории.',
    {
      operationId: succeeded.operationId,
      publicationId: corrupt,
      result: succeeded.result.outcome,
    },
  )
  if (evidence)
    await writeFile(
      join(evidence, 'quarantine.json'),
      JSON.stringify(
        {
          source: 'LOCAL_POSTGRESQL_BFF_CHROMIUM_FIXTURE_EL_CL_REAL_KZG',
          publicationId: corrupt,
          quarantined,
          preservedBytes: corruptBytes.length,
          sha256,
          distinctSuppliedProofs: witness.rowCount,
          replacementAvailability: (await detail()).availability,
          readerRawReadDenied: true,
        },
        null,
        2,
      ) + '\n',
    )
  if (evidence)
    await writeFile(
      join(evidence, 'retrieval-retry.json'),
      JSON.stringify(
        {
          source: 'LOCAL_POSTGRESQL_BFF_CHROMIUM_FIXTURE_EL_CL_REAL_KZG',
          publicationId: corrupt,
          initialObservations: before.length,
          finalObservations: after.length,
          lostResponseReplayed: true,
          terminalWriteRolledBack: true,
          unselectedArchiveReads: archiveReads,
          expired,
          succeeded,
          commitment: fixture.commitment,
        },
        null,
        2,
      ) + '\n',
    )
}
