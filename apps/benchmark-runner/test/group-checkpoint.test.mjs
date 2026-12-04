import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { execFile } from 'node:child_process'
import { appendFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { fileURLToPath, URL } from 'node:url'
import test from 'node:test'
import { coreStatus } from '../dist/core-stop.js'
import { verifyCore } from '../dist/verify-core.js'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
for (const [label, extra] of [['core', []], ['research', ['--experiment', 'transport-calldata']]]) {
  test(label + ' checkpoint survives process exit and uncommitted journal tail, replays identical bytes', { timeout: 180000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'bb-group-pause-')), dir = join(root, 'run')
    const args = [cli, 'run', 'core', 'W1-01', '1', 'pseudorandom', 'medium', 'blobbus_v1', dir, ...extra]
    const options = { env: { ...process.env, BB_CAMPAIGN_CONTROL_DIR: root }, timeout: 120000, maxBuffer: 8 << 20 }
    const start = () => exec(process.execPath, args, options)
    try {
      const first = start()
      await Promise.race([first.then(() => { throw Error('Run ended before pause') }), (async () => {
        while (first.child.exitCode === null && first.child.signalCode === null) {
          if ((await stat(join(dir, 'cohort.jsonl.gz')).catch(() => null))?.size > 0) break
          await delay(5)
        }
        await writeFile(join(root, 'pause.request'), '')
      })()])
      const paused = JSON.parse((await first).stdout)
      assert.equal(paused.status, 'PAUSED_CHECKPOINTED')
      assert.ok(paused.offered > 0)
      assert.equal(coreStatus(dir).status, 'PAUSED_CHECKPOINTED')
      const idx = JSON.parse(await readFile(join(dir, 'checkpoint.json'), 'utf8'))
      assert.equal(idx.offered, paused.offered)
      assert.equal(idx.phase, 'GENERATING')
      await rm(join(root, 'pause.request'))
      await appendFile(join(dir, 'cohort.jsonl.gz'), Buffer.from('partial gzip member after worker crash'))
      const resumed = JSON.parse((await start()).stdout)
      assert.equal(resumed.status, 'COMPLETED')
      assert.ok(resumed.offered > paused.offered)
      const tails = await readdir(join(dir, 'journal-tails'))
      assert.equal(tails.length, 1)
      assert.equal(await readFile(join(dir, 'journal-tails', tails[0]), 'utf8'), 'partial gzip member after worker crash')
      assert.ok((await stat(join(dir, 'progress-history.sqlite'))).size > 0)
      const verified = await verifyCore(dir)
      assert.equal(verified.verified, true)
      assert.equal(verified.resultSha256, resumed.resultSha256)
      await assert.rejects(stat(join(dir, 'checkpoint.json')), { code: 'ENOENT' })
    } finally { await rm(root, { recursive: true, force: true }) }
  })
}

test('killed worker recovers its last committed generation and retains the survived bytes', { timeout: 120000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bb-group-crash-')), dir = join(root, 'run')
  const args = [cli, 'run', 'core', 'W1-01', '1', 'pseudorandom', 'medium', 'calldata_immediate_v1', dir]
  const options = { env: { ...process.env, BB_CAMPAIGN_CONTROL_DIR: root }, timeout: 90000 }
  try {
    const running = exec(process.execPath, args, options)
    const killed = assert.rejects(running, { signal: 'SIGKILL' })
    while (running.child.exitCode === null && running.child.signalCode === null) {
      if ((await stat(join(dir, 'cohort.jsonl.gz')).catch(() => null))?.size > 0) break
      await delay(5)
    }
    assert.ok(running.child.kill('SIGKILL'))
    await killed
    assert.equal(coreStatus(dir).status, 'INTERRUPTED')
    const recovered = JSON.parse((await exec(process.execPath, args, options)).stdout)
    assert.equal(recovered.status, 'COMPLETED')
    assert.ok((await readdir(join(dir, 'journal-tails'))).length > 0)
    assert.equal((await verifyCore(dir)).resultSha256, recovered.resultSha256)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('drain resumes from the next model slot after cohort generation has ended', async context => {
  const { GroupCheckpoint, PausedCheckpoint } = await import('../dist/group-checkpoint.js')
  const { runCore } = await import('../dist/core-run.js')
  const { readFileSync, writeFileSync, existsSync } = await import('node:fs')
  const root = await mkdtemp(join(tmpdir(), 'bb-group-drain-')), dir = join(root, 'run')
  const args = ['W1-01', '1', 'pseudorandom', 'medium', 'blobbus_v1', dir]
  const due = GroupCheckpoint.prototype.due
  try {
    const marker = join(root, 'pause.request'), progress = join(dir, 'progress.json')
    const hook = context.mock.method(GroupCheckpoint.prototype, 'due', function () {
      if (existsSync(progress) && JSON.parse(readFileSync(progress, 'utf8')).phase === 'DRAINING')
        writeFileSync(marker, '')
      return due.call(this)
    })
    await assert.rejects(runCore(args, undefined, undefined, root), PausedCheckpoint)
    const idx = JSON.parse(await readFile(join(dir, 'checkpoint.json'), 'utf8'))
    assert.equal(idx.phase, 'DRAINING')
    hook.mock.restore()
    await rm(marker)
    const resumed = await runCore(args, undefined, undefined, root)
    assert.equal(resumed.offered, idx.offered)
    const verified = await verifyCore(dir)
    assert.equal(verified.resultSha256, resumed.resultSha256)
  } finally { await rm(root, { recursive: true, force: true }) }
})
