import { verifyAnalysis } from './benchmark-analysis.mjs'
import { fileURLToPath, URL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'

export async function verifyBenchmarks({
  api,
  cookie,
  csrf,
  publicOrigin,
  manifest,
  control,
  owner,
}) {
  const path = '/v1/control/benchmark-runs',
    mutation = '/bff/v1/benchmark-runs/reference-imports'
  const get = (url, credentials = cookie) =>
    api.inject({ url, headers: { cookie: credentials } })
  const submit = (headers, body = {}) =>
    api.inject({
      method: 'POST',
      url: mutation,
      headers: {
        cookie,
        origin: publicOrigin,
        'idempotency-key': randomUUID(),
        'x-csrf-token': csrf,
        ...headers,
      },
      payload: body,
    })
  assert.equal((await get(path, '')).statusCode, 401)
  assert.deepEqual((await get(path)).json().items, [])
  assert.equal((await submit({ 'x-csrf-token': 'invalid' })).statusCode, 403)
  assert.equal((await submit({}, { directory: '/tmp' })).statusCode, 400)
  const command = { 'idempotency-key': randomUUID() }
  const requests = await Promise.all([submit(command), submit(command)])
  assert.ok(requests[0].json().operationId)
  assert.equal(requests[0].json().operationId, requests[1].json().operationId)
  assert.equal(requests[0].statusCode, 200, requests[0].body)
  assert.deepEqual(requests[0].json().runIds, requests[1].json().runIds)
  assert.equal(requests[0].json().runIds.length, 7)
  const first = (await get(path + '?limit=2')).json()
  assert.equal(first.items.length, 2)
  const cursor = encodeURIComponent(first.nextCursor)
  assert.equal((await get(path + '?limit=1&cursor=' + cursor)).statusCode, 409)
  assert.equal((await get(path + '?cursor=broken')).statusCode, 400)
  const next = (await get(path + '?cursor=' + cursor)).json()
  assert.equal(next.snapshotAt, first.snapshotAt)
  assert.ok(
    next.items.every((b) => !first.items.some((a) => a.runId === b.runId)),
  )
  const run = path + '/' + requests[0].json().runIds[0]
  const detail = (await get(run)).json()
  assert.equal(detail.report.summary.completeness, 'UNRESOLVED')
  assert.equal(
    detail.report.policies[7].steady.conditionalAcceptedToRpcP95Ms,
    26389,
  )
  const analysis = (await get(run + '/analysis')).json()
  assert.equal(analysis.resultSha256, detail.report.resultSha256)
  const { scenario, fee, seed } = detail.run
  await verifyAnalysis(
    analysis,
    fileURLToPath(
      new URL(
        '../../../infra/evidence/benchmark-core/' +
          scenario +
          '/' +
          fee +
          '/' +
          seed +
          '/',
        import.meta.url,
      ),
    ),
  )
  // Simulate a pre-018 immutable import and recover additional aggregates.
  await owner.query(
    'UPDATE control.benchmark_runs SET analysis=NULL WHERE id=$1',
    [detail.run.runId],
  )
  assert.deepEqual((await get(run + '/analysis')).json(), analysis)
  assert.equal((await get(run + '/analysis?directory=x')).statusCode, 400)
  assert.equal(detail.run.appId, manifest.appId)
  assert.notEqual(detail.report.workloadAppId, detail.run.appId)
  const [artifact] = (await get(run + '/artifacts')).json()
  let privateUrl, privateOperation, defaultUrl
  const exportBody = {
    format: 'research-bundle',
    reason: 'Воспроизведение симуляции',
  }
  const exportZip = (key, body, headers = {}) =>
    api.inject({
      method: 'POST',
      url: run + '/exports',
      headers: {
        cookie,
        origin: publicOrigin,
        'x-csrf-token': csrf,
        'idempotency-key': key,
        ...headers,
      },
      payload: body,
    })
  assert.equal(
    (await exportZip(randomUUID(), exportBody, { 'x-csrf-token': '' }))
      .statusCode,
    403,
  )
  assert.equal(
    (await exportZip(randomUUID(), { ...exportBody, path: '/data' }))
      .statusCode,
    400,
  )
  for (const [includePayload, expected, size] of [
    [
      false,
      '515cc9e9d48b9f3f798fcdda14fcf3a430b9b92f8514f8f04d036c4cea6d6a3f',
      804805,
    ],
    [
      true,
      '02c8c56847260e7dd1ae14f4ea9961186c35c64ce13cc23fc577db6b40cb8033',
      870108,
    ],
  ]) {
    const key = randomUUID(),
      body = { ...exportBody, includePayload }
    const initial = await exportZip(key, body)
    assert.equal(initial.statusCode, 202, initial.body)
    const op = initial.json()
    assert.equal(op.status, 'PENDING')
    assert.equal(initial.headers.location, op.statusUrl)
    assert.equal(
      (await exportZip(key, body)).json().operationId,
      op.operationId,
    )
    assert.equal(
      (await exportZip(key, { ...body, reason: 'changed' })).statusCode,
      409,
    )
    let current
    for (let i = 0; i < 200; i++) {
      current = (await get(op.statusUrl)).json()
      if (!['PENDING', 'RUNNING'].includes(current.status)) break
      await delay(100)
    }
    assert.equal(current.status, 'SUCCEEDED', JSON.stringify(current))
    const replay = await exportZip(key, body)
    assert.equal(replay.statusCode, 200)
    assert.deepEqual(replay.json().result, current.result)
    const a = (await get(run + '/artifacts'))
      .json()
      .find((x) => x.id === current.result.artifactId)
    assert.equal(a.requiresPayloadScope, includePayload)
    const zip = await get(a.downloadUrl)
    assert.equal(zip.statusCode, 200, zip.headers['content-type'])
    assert.equal(zip.headers['content-type'], 'application/zip')
    assert.equal(zip.rawPayload.length, size)
    assert.equal(a.sha256, expected)
    assert.equal(
      createHash('sha256').update(zip.rawPayload).digest('hex'),
      expected,
    )
    if (includePayload) {
      assert.equal(
        (
          await owner.query(
            'SELECT count(*) FROM control.benchmark_payload_downloads WHERE artifact_id=$1',
            [a.id],
          )
        ).rows[0].count,
        '1',
      )
      privateUrl = a.downloadUrl
      privateOperation = op.statusUrl
    } else {
      defaultUrl = a.downloadUrl
    }
  }
  const file = await get(artifact.downloadUrl)
  assert.equal(file.statusCode, 200)
  assert.equal(String(file.rawPayload.length), artifact.byteLength)
  assert.equal(file.headers['content-length'], artifact.byteLength)
  assert.equal(
    file.headers['content-digest'],
    'sha-256=:' + Buffer.from(artifact.sha256, 'hex').toString('base64') + ':',
  )
  assert.equal(
    file.headers['content-disposition'],
    'attachment; filename="benchmark-' + artifact.id + '.json"',
  )
  assert.equal(
    createHash('sha256').update(file.rawPayload).digest('hex'),
    artifact.sha256,
  )
  assert.deepEqual(file.json(), detail.report)
  assert.doesNotMatch(
    file.body,
    /"(?:payload|signature|rawTransaction|token|password)"\s*:/i,
  )
  assert.equal((await get(artifact.downloadUrl + '?uri=other')).statusCode, 400)
  assert.equal(
    (await get(artifact.downloadUrl.replace(artifact.id, randomUUID())))
      .statusCode,
    404,
  )
  assert.equal(
    (await get(path + '?appId=0x' + 'ff'.repeat(32))).statusCode,
    403,
  )
  // Store the same report in a second installation namespace; neither detail nor download accepts its ID.
  const other = await control.query(
    `INSERT INTO control.benchmark_runs(app_id,stand_digest,result_digest,imported_by,status,completeness,summary,report,artifact_digest) SELECT app_id,sha256(stand_digest),result_digest,imported_by,status,completeness,summary,report,artifact_digest FROM control.benchmark_runs WHERE id=$1 RETURNING id,artifact_id`,
    [detail.run.runId],
  )
  const foreign = path + '/' + other.rows[0].id
  assert.equal((await get(foreign)).statusCode, 404)
  assert.equal((await get(foreign + '/analysis')).statusCode, 404)
  assert.equal(
    (
      await get(
        foreign + '/artifacts/' + other.rows[0].artifact_id + '/download',
      )
    ).statusCode,
    404,
  )
  assert.equal((await get(path)).json().items.length, 7)
  await assert.rejects(
    control.query("UPDATE control.benchmark_runs SET status='COMPLETED'"),
    (e) => e.code === '42501',
  )
  const badBytes = Buffer.from(
    JSON.stringify({
      ...detail.report,
      resultSha256: createHash('sha256')
        .update(Buffer.from(detail.report.resultSha256, 'hex'))
        .digest('hex'),
      extra: 'UNEXPECTED_STORED_CONTENT',
    }),
  )
  const corrupt = (
    await control.query(
      `INSERT INTO control.benchmark_runs(app_id,stand_digest,result_digest,imported_by,status,completeness,summary,report,artifact_digest)
   SELECT app_id,stand_digest,sha256(result_digest),imported_by,status,completeness,summary,$2,sha256($2)
   FROM control.benchmark_runs WHERE id=$1 RETURNING id,artifact_id`,
      [detail.run.runId, badBytes],
    )
  ).rows[0]
  try {
    for (const suffix of [
      '',
      '/artifacts/' + corrupt.artifact_id + '/download',
    ]) {
      const response = await get(path + '/' + corrupt.id + suffix)
      assert.equal(response.statusCode, 503)
      assert.equal(response.json().error.code, 'BENCHMARK_REPORT_INVALID')
      assert.doesNotMatch(response.body, /UNEXPECTED_STORED_CONTENT/)
    }
  } finally {
    await owner.query('DELETE FROM control.benchmark_runs WHERE id=$1', [
      corrupt.id,
    ])
  }
  return {
    downloadUrl: artifact.downloadUrl,
    privateUrl,
    privateOperation,
    defaultUrl,
    exportsUrl: run + '/exports',
    exportBody,
  }
}
