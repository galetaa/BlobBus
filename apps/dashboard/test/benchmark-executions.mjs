import { verifyAnalysis } from './benchmark-analysis.mjs'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { URL, fileURLToPath } from 'node:url'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
const cli = fileURLToPath(
  new URL('../../benchmark-runner/dist/cli.js', import.meta.url),
)
export async function verifyExecutions({
  api,
  cookie,
  csrf,
  publicOrigin,
  review,
  manifest,
  restart,
  owner,
}) {
  const url = '/v1/control/benchmark-runs'
  const get = async (path) =>
    await api.inject({ url: path, headers: { cookie } })
  const post = (path, body, key = randomUUID()) =>
    api.inject({
      url: path,
      method: 'POST',
      headers: {
        cookie,
        origin: publicOrigin,
        'x-csrf-token': csrf,
        'idempotency-key': key,
      },
      payload: body,
    })
  const checked = (await get(review.path)).json()
  const input = {
    ...review.body,
    dryRun: false,
    reviewId: review.reviewId,
    reviewSha256: checked.reviewSha256,
  }
  assert.equal((await post(url, { ...input, seed: '1001' })).statusCode, 409)
  assert.equal(
    (await post(url, { ...input, reviewSha256: '0'.repeat(64) })).statusCode,
    409,
  )
  const denied = (await get(review.denied.path)).json()
  assert.equal(
    (
      await post(url, {
        ...input,
        budgetLimitWei: '0',
        reviewId: review.denied.reviewId,
        reviewSha256: denied.reviewSha256,
      })
    ).statusCode,
    422,
  )
  let first
  for (const stop of [false, true]) {
    const key = randomUUID(),
      body = stop ? { ...input, rerunOf: first } : input
    const initial = await post(url, body, key)
    assert.equal(initial.statusCode, 202, initial.body)
    const start = initial.json()
    assert.equal(start.status, 'PENDING')
    assert.equal((await post(url, body, key)).json().runId, start.runId)
    assert.equal(
      (await post(url, { ...body, reason: 'different' }, key)).statusCode,
      409,
    )
    const path = url + '/' + start.runId
    assert.equal((await get(path + '/analysis')).statusCode, 409)
    const exportBody = {
      format: 'research-bundle',
      reason: 'Проверить журналы прогона',
      includePayload: true,
    }
    assert.equal((await post(path + '/exports', exportBody)).statusCode, 409)
    let command
    if (stop) {
      assert.notEqual(first, start.runId)
      const sk = randomUUID(),
        sb = { reason: 'Сверить уже принятые события' }
      const req = await post(path + '/stop', sb, sk)
      assert.equal(req.statusCode, 202, req.body)
      command = req.json()
      assert.equal(
        (await post(path + '/stop', sb, sk)).json().operationId,
        command.operationId,
      )
    } else {
      first = start.runId
      const dir = join(process.env.BB_BENCHMARK_RUN_DIR, manifest.digest, first)
      let original
      for (let i = 0; i < 500 && !original; i++) {
        try {
          original = await readFile(join(dir, 'output/worker.json'), 'utf8')
        } catch (e) {
          if (e.code !== 'ENOENT') throw e
          await delay(20)
        }
      }
      assert.ok(original)
      await assert.rejects(
        promisify(execFile)('flock', [
          '-n',
          '-E',
          '75',
          join(dir, 'worker.lock'),
          'true',
        ]),
        (e) => e.code === 75,
      )
      api = await restart()
      assert.equal((await post(url, body, key)).json().runId, first)
      assert.equal(
        await readFile(join(dir, 'output/worker.json'), 'utf8'),
        original,
      )
    }
    let data
    for (let i = 0; i < 400; i++) {
      const r = await get(path)
      assert.equal(r.statusCode, 200, r.body)
      data = r.json()
      if (data.finishedAt) break
      await delay(150)
    }
    assert.equal(
      data.run.lifecycle,
      stop ? 'STOPPED' : 'COMPLETED',
      JSON.stringify(data),
    )
    assert.equal(data.outcome.reviewSha256, checked.reviewSha256)
    const { reviewSha256, ...document } = data.review
    assert.equal(
      createHash('sha256').update(JSON.stringify(document)).digest('hex'),
      reviewSha256,
    )
    assert.equal(data.outcome.policies.length, 8)
    const report = (await get(path + '/analysis')).json()
    assert.equal(report.resultSha256, data.outcome.resultSha256)
    assert.equal(report.status, data.run.lifecycle)
    await verifyAnalysis(
      report,
      join(
        process.env.BB_BENCHMARK_RUN_DIR,
        manifest.digest,
        start.runId,
        'output',
      ),
    )

    assert.equal(data.progress.phase, 'WRITING')
    assert.equal(data.rerunOf, stop ? first : null)
    if (stop) {
      assert.ok(data.outcome.stop)
      assert.equal(
        (await get(command.statusUrl)).json().result.outcome,
        'STOPPED',
      )
    } else assert.equal(data.outcome.offered, checked.workload.offered)
    assert.equal((await get(start.statusUrl)).json().status, 'SUCCEEDED')
    assert.equal((await post(url, body, key)).statusCode, 200)
    assert.equal(
      (await post(path + '/stop', { reason: 'Поздняя остановка' })).statusCode,
      409,
    )
    const [artifact] = (await get(path + '/artifacts')).json()
    const file = await get(artifact.downloadUrl)
    assert.equal(file.statusCode, 200, file.body)
    assert.equal(
      createHash('sha256').update(file.rawPayload).digest('hex'),
      artifact.sha256,
    )
    assert.deepEqual(file.json(), data.outcome)
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        cli,
        'verify',
        'core',
        join(
          process.env.BB_BENCHMARK_RUN_DIR,
          manifest.digest,
          start.runId,
          'output',
        ),
      ],
      { maxBuffer: 131072 },
    )
    const proof = JSON.parse(stdout)
    assert.equal(proof.verified, true)
    assert.equal(proof.resultSha256, data.outcome.resultSha256)
    if (!stop) {
      const ek = randomUUID()
      const response = await post(path + '/exports', exportBody, ek)
      assert.equal(response.statusCode, 202, response.body)
      const job = response.json()
      let op
      for (let i = 0; i < 600; i++) {
        op = (await get(job.statusUrl)).json()
        if (['FAILED', 'SUCCEEDED'].includes(op.status)) break
        await delay(150)
      }
      assert.equal(op.status, 'SUCCEEDED', JSON.stringify(op))
      const artifacts = (await get(path + '/artifacts')).json()
      const bundle = artifacts.find((a) => a.id === op.result.artifactId)
      assert.equal(bundle.requiresPayloadScope, true)
      const source = join(
        process.env.BB_BENCHMARK_RUN_DIR,
        manifest.digest,
        start.runId,
        'output',
      )
      // A restored schema-018 terminal row has latency measurements, but no
      // publication projection. Its first authenticated recovery is cached.
      const legacyId = randomUUID(),
        dir = join(process.env.BB_BENCHMARK_RUN_DIR, manifest.digest, legacyId)
      const older = {
        ...report,
        policies: report.policies.map((policy) => {
          const old = { ...policy }
          delete old.publication
          return old
        }),
      }
      await owner.query(
        `INSERT INTO control.benchmark_executions(id,app_id,stand_digest,actor_id,review_id,review_digest,lifecycle,started_at,finished_at,progress,outcome,report,report_digest,analysis)
       SELECT $1,app_id,stand_digest,actor_id,review_id,review_digest,lifecycle,started_at,finished_at,progress,outcome,report,report_digest,$2 FROM control.benchmark_executions WHERE id=$3`,
        [legacyId, older, start.runId],
      )
      const lookup = url + '/' + legacyId + '/analysis'
      try {
        assert.deepEqual((await get(lookup)).json(), older)
        await mkdir(dir, { mode: 0o700 })
        await rename(source, join(dir, 'output'))
        try {
          assert.deepEqual((await get(lookup)).json(), report)
        } finally {
          await rename(join(dir, 'output'), source)
        }
        assert.deepEqual((await get(lookup)).json(), report)
        assert.equal(
          (
            await owner.query(
              'SELECT run_id FROM control.benchmark_recovered_analysis WHERE run_id=$1',
              [legacyId],
            )
          ).rowCount,
          1,
        )
      } finally {
        await owner.query(
          'DELETE FROM control.benchmark_executions WHERE id=$1',
          [legacyId],
        )
        await rm(dir, { recursive: true, force: true })
      }
      await rename(source, source + '.offline')
      try {
        assert.deepEqual((await get(path + '/analysis')).json(), report)
        const download = await get(bundle.downloadUrl)
        assert.equal(download.statusCode, 200)
        assert.equal(
          createHash('sha256').update(download.rawPayload).digest('hex'),
          bundle.sha256,
        )
      } finally {
        await rename(source + '.offline', source)
      }
      assert.equal(
        (await post(path + '/exports', exportBody, ek)).json().operationId,
        job.operationId,
      )
    }
  }
  return first
}
