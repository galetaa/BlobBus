import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import process from 'node:process'
import { URL, fileURLToPath } from 'node:url'
import test from 'node:test'
import { coreProfile } from '../dist/core-profile.js'
import { previewCore } from '../dist/core-preview.js'
import { runCore } from '../dist/core-run.js'
import { coreStatus, requestCoreStop } from '../dist/core-stop.js'
import { verifyCore } from '../dist/verify-core.js'

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const exec = promisify(execFile)
const params = ['W1-01', '1', 'pseudorandom', 'medium', 'calldata_immediate_v1']
const lines = async (path) =>
  gunzipSync(await readFile(path))
    .toString()
    .trimEnd()
    .split('\n')
    .map((s) => JSON.parse(s))

test(
  'actual stop command retains the generated prefix, reconciles prepared work and is repeatable',
  { timeout: 120000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'bb-live-stop-')),
      run = join(root, 'run')
    const child = exec(
      process.execPath,
      [cli, 'run', 'core', 'W1-1', ...params.slice(1), run],
      { timeout: 100000 },
    )
    try {
      // Wait for a committed chunk of signed input in a live run.
      await Promise.race([
        child.then(() => {
          throw Error('run ended before stop')
        }),
        (async () => {
          while (
            child.child.exitCode === null &&
            child.child.signalCode === null
          ) {
            try {
              if ((await stat(join(run, 'cohort.jsonl.gz'))).size > 0) break
            } catch (e) {
              if (e.code !== 'ENOENT') throw e
            }
            await delay(10)
          }
        })(),
      ])
      const active = coreStatus(run)
      assert.equal(active.status, 'RUNNING')
      assert.equal(active.worker, 'LIVE')
      assert.equal(active.progress.phase, 'GENERATING')
      const command = () =>
        exec(process.execPath, [cli, 'stop', 'core', run]).then((r) =>
          JSON.parse(r.stdout),
        )
      const replies = await Promise.all([command(), command()])
      assert.ok(
        replies.every((r) => ['STOPPING', 'STOPPED'].includes(r.status)),
      )
      const result = JSON.parse((await child).stdout)
      assert.equal(result.status, 'STOPPED')
      assert.equal(result.stop.phase, 'GENERATING')
      assert.ok(result.offered > 0)
      const events = await lines(join(run, 'cohort.jsonl.gz'))
      assert.equal(events.at(-1).kind, 'stopped')
      assert.equal(events.at(-1).offered, result.offered)
      const ledger = await lines(join(run, params.at(-1) + '.jsonl.gz'))
      const idx = ledger.findIndex((r) => r.kind === 'STOPPING')
      assert.ok(idx >= 0)
      const after = ledger.slice(idx + 1)
      assert.ok(after.some((r) => r.kind === 'FINALIZED'))
      assert.ok(
        !after.some((r) =>
          ['ACCEPTED', 'PREPARED', 'DECISION'].includes(r.kind),
        ),
      )
      assert.equal(result.results[0].completeness, 'CENSORED')
      const status = JSON.parse(
        (await exec(process.execPath, [cli, 'status', 'core', run])).stdout,
      )
      assert.equal(status.status, 'STOPPED')
      assert.equal(status.completeness, 'CENSORED')
      assert.equal(status.progress.offered, result.offered)
      const [p] = status.progress.policies
      for (const field of ['accepted', 'dispatched', 'applied'])
        assert.equal(
          p[field],
          result.results[0].warmup[field] + result.results[0].steady[field],
        )
      assert.equal(
        p.included,
        ledger.filter((r) => r.kind === 'EVENT' && r.included !== null).length,
      )
      assert.equal(p.finalized, p.applied)
      assert.equal((await command()).status, 'STOPPED')
      assert.equal((await verifyCore(run)).status, 'STOPPED')
      const preserved = await readFile(join(run, 'progress.json'))
      const changed = JSON.parse(preserved)
      changed.policies[0].dispatched++
      await writeFile(join(run, 'progress.json'), JSON.stringify(changed))
      await assert.rejects(verifyCore(run), /PROGRESS_MISMATCH/)
      await writeFile(join(run, 'progress.json'), preserved)
      await writeFile(join(run, 'stop.json'), '{}\n')
      await assert.rejects(verifyCore(run), /STOP_REPLAY_MISMATCH/)
    } finally {
      child.child.kill()
      await child.catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  },
)

test('stop before admission preserves the full review and a reproducible empty prefix', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bb-empty-stop-')),
    dir = join(root, 'run')
  try {
    const preview = await previewCore(await coreProfile(params))
    const r = await runCore(
      [...params, dir, '--review-sha256', preview.reviewSha256],
      { phase: 'GENERATING', offered: 0, atMs: 0 },
    )
    assert.ok(preview.workload.offered > 0)
    assert.equal(r.offered, 0)
    assert.equal(r.results[0].completeness, 'CENSORED')
    assert.equal(r.results[0].finalizedWei, 0n)
    assert.equal((await verifyCore(dir)).status, 'STOPPED')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('stop during drain retains all generated rows and unresolved fee reservations through horizon', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bb-drain-stop-')),
    dir = join(root, 'run')
  try {
    const profile = await coreProfile(params)
    const r = await runCore([...params, dir], {
      phase: 'DRAINING',
      offered: 193,
      atMs: profile.plan.censorAtMs,
    })
    assert.equal(r.status, 'STOPPED')
    assert.equal(
      (await lines(join(dir, 'cohort.jsonl.gz'))).at(-1).kind,
      'complete',
    )
    assert.equal(r.results[0].completeness, 'UNRESOLVED')
    assert.ok(r.results[0].provisionalWei > 0n)
    assert.ok(r.results[0].upperReservedWei >= r.results[0].provisionalWei)
    assert.equal((await verifyCore(dir)).offered, 193)
    assert.equal(requestCoreStop(dir).status, 'STOPPED')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test(
  'hard worker loss retains its last snapshot and is distinguishable from a successful stop',
  { skip: process.platform !== 'linux' },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'bb-lost-worker-')),
      dir = join(root, 'run')
    const child = spawn(
      process.execPath,
      [cli, 'run', 'core', 'W1-1', ...params.slice(1), dir],
      { stdio: 'ignore' },
    )
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', resolve)
    })
    try {
      for (;;) {
        if (child.exitCode !== null || child.signalCode !== null)
          throw Error('early worker exit')
        try {
          if (coreStatus(dir).progress !== null) break
        } catch (e) {
          if (e.code !== 'ENOENT') throw e
        }
        await delay(10)
      }
      assert.equal(coreStatus(dir).worker, 'LIVE')
      assert.ok(child.kill('SIGKILL'))
      await closed
      const lost = coreStatus(dir)
      assert.equal(lost.status, 'FAILED')
      assert.equal(lost.error, 'WORKER_EXITED')
      assert.equal(lost.progress.phase, 'GENERATING')
      assert.equal(requestCoreStop(dir).status, 'FAILED')
      await assert.rejects(stat(join(dir, 'result.json')), { code: 'ENOENT' })
    } finally {
      child.kill()
      await closed
      await rm(root, { recursive: true, force: true })
    }
  },
)
