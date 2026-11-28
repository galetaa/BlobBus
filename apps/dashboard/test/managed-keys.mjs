import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { checkApiGrant } from '@blobbus/db/api-grant'
import pg from 'pg'
export async function verifyKeys(request, ownerId, manifest, control) {
  const route = '/control/api-keys',
    lane = manifest.lanes[0],
    expiry = new Date(Date.now() + 24 * 3600000).toISOString()
  const create = {
    ownerId,
    label: 'GPU intake',
    scopes: ['events:publish'],
    appIds: [manifest.appId],
    producerEpochs: [
      { producer: lane.producer, producerEpoch: lane.producerEpoch },
    ],
    serviceClasses: [2],
    expiresAt: expiry,
    reason: 'Проверка ключа',
  }
  const header = () => ({ 'idempotency-key': randomUUID() })
  assert.equal(
    (await request('POST', route, { ...create, expiresAt: null }, header()))
      .status,
    422,
  )
  assert.equal(
    (
      await request(
        'POST',
        route,
        {
          ...create,
          expiresAt: new Date(Date.now() + 91 * 86400000).toISOString(),
        },
        header(),
      )
    ).status,
    422,
  )
  assert.equal(
    (
      await request(
        'POST',
        route,
        { ...create, appIds: ['0x' + 'f'.repeat(64)] },
        header(),
      )
    ).status,
    403,
  )
  assert.equal(
    (
      await request(
        'POST',
        route,
        {
          ...create,
          producerEpochs: [{ producer: lane.producer, producerEpoch: '99' }],
        },
        header(),
      )
    ).status,
    422,
  )
  assert.equal(
    (
      await request(
        'POST',
        route,
        { ...create, scopes: ['payload:read'] },
        header(),
      )
    ).status,
    403,
  )
  const h = header()
  const results = await Promise.all([
    request('POST', route, create, h),
    request('POST', route, create, h),
  ])
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 201])
  const first = results.find((r) => r.status === 201).body,
    again = results.find((r) => r.status === 200).body
  assert.equal(first.key.revision, '1')
  assert.ok(typeof first.apiKey === 'string')
  assert.equal(again.secretUnavailable, true)
  assert.ok(!Object.hasOwn(again, 'apiKey'))
  assert.equal(first.operationId, again.operationId)
  assert.equal(
    (await request('POST', route, { ...create, label: 'changed' }, h)).status,
    409,
  )
  const other = await request(
    'POST',
    route,
    { ...create, label: 'Другой ключ' },
    header(),
  )
  assert.equal(other.status, 201)
  const page = await request('GET', route + '?limit=1')
  assert.equal(page.status, 200)
  assert.deepEqual(page.body.items, [first.key])
  assert.ok(page.body.hasMore)
  const rest = await request('GET', route + '?cursor=' + page.body.nextCursor)
  assert.deepEqual(rest.body.items, [other.body.key])
  assert.equal(
    (await request('GET', '/control/users?cursor=' + page.body.nextCursor))
      .status,
    400,
  )
  const intake = new pg.Pool({ user: 'bb_test_intake_auth' })
  try {
    const check = () =>
      checkApiGrant(
        intake,
        'Bearer ' + first.apiKey,
        manifest.appId,
        {
          producer: lane.producer,
          producerEpoch: lane.producerEpoch,
          serviceClass: 2,
        },
        'events:publish',
      )
    assert.equal((await check()).id, first.key.keyId)
    const revoke = route + '/' + first.key.keyId + '/revoke',
      r = header(),
      body = { expectedRevision: '1', reason: 'Проверка отзыва' }
    assert.equal(
      (
        await request(
          'POST',
          revoke,
          { ...body, expectedRevision: '2' },
          header(),
        )
      ).status,
      409,
    )
    const done = await request('POST', revoke, body, r)
    assert.equal(done.status, 200)
    assert.equal(done.body.key.revision, '2')
    assert.ok(done.body.key.revokedAt)
    assert.equal((await check()).error, 'INVALID_API_KEY')
    assert.equal(
      (await request('POST', revoke, body, r)).body.operationId,
      done.body.operationId,
    )
    assert.equal(
      (await request('POST', route, create, h)).body.key.revision,
      '2',
    )
    const stored = await control.query(
      'SELECT (SELECT to_jsonb(k) FROM control.api_keys k WHERE key_id=$1) metadata,(SELECT jsonb_agg(to_jsonb(o)) FROM control.key_operations o WHERE key_id=$1) operations,(SELECT jsonb_agg(metadata) FROM control.user_snapshot_rows) snapshots',
      [first.key.keyId],
    )
    assert.ok(!JSON.stringify(stored.rows).includes(first.apiKey.split('.')[1]))
  } finally {
    await intake.end()
  }
}
