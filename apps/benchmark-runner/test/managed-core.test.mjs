import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { URL, fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { coreProfile } from '../dist/core-profile.js'
import { previewCore } from '../dist/core-preview.js'

test('reacquiring the run lock retains the partial output after abrupt managed worker exit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bb-managed-crash-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const args = ['W1-01', '1', 'pseudorandom', 'medium', 'paired']
  const review = await previewCore(await coreProfile(args))
  const command = [
    '-n',
    '-F',
    join(dir, 'worker.lock'),
    process.execPath,
    fileURLToPath(new URL('../dist/managed-core.js', import.meta.url)),
    dir,
    ...args,
    '--review-sha256',
    review.reviewSha256,
  ]
  const worker = spawn('flock', command, { stdio: 'ignore' })
  t.after(() => {
    if (worker.exitCode === null && !worker.signalCode) worker.kill()
  })
  const exit = once(worker, 'exit')
  let original
  for (let i = 0; i < 1000 && !original; i++) {
    try {
      original = await readFile(join(dir, 'output', 'progress.json'))
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
      await delay(10)
    }
  }
  assert.ok(original)
  assert.ok(worker.kill('SIGKILL'))
  assert.equal((await exit)[1], 'SIGKILL')
  const evidence = await readFile(join(dir, 'output', 'progress.json'))
  const identity = await readFile(join(dir, 'output', 'worker.json'))
  await promisify(execFile)('flock', command)
  assert.deepEqual(
    JSON.parse(await readFile(join(dir, 'outcome.json'), 'utf8')),
    { error: 'WORKER_EXITED' },
  )
  assert.deepEqual(await readFile(join(dir, 'output', 'worker.json')), identity)
  assert.deepEqual(
    await readFile(join(dir, 'output', 'progress.json')),
    evidence,
  )
  await assert.rejects(
    readFile(join(dir, 'output', 'result.json')),
    (e) => e.code === 'ENOENT',
  )
})
