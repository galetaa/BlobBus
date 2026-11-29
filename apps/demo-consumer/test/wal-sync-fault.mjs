// T-REL-016 on Linux. Only the disposable child and its SQLite WAL are traced.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { consumeOnce, migrateConsumer } from '../dist/index.js'
import { open, events, delivery } from './support.mjs'

async function applyWithReader(store) {
  const item = await delivery(events[0])
  const acknowledged = []
  const rejected = []
  const reader = {
    subscriptionId: item.subscriptionId,
    poll: async () => [item],
    acknowledge: async (intent) => {
      assert.equal(store.db.isTransaction, false)
      const receipt = store.db
        .prepare('SELECT local_commit_id FROM inbox WHERE event_id = ?')
        .get(Buffer.from(intent.eventId.slice(2), 'hex'))
      assert.equal(receipt.local_commit_id, intent.localCommitId)
      acknowledged.push(intent.localCommitId)
    },
    nack: async (_, reason) => rejected.push(reason),
  }
  const outcome = await consumeOnce(store, reader, randomUUID(), 1)
  return { outcome, acknowledged, rejected }
}

async function qualify() {
  const directory = mkdtempSync(join(tmpdir(), 'bb-wal-sync-'))
  const dbPath = join(directory, 'consumer.sqlite')
  try {
    migrateConsumer(dbPath)
    // Keep the WAL open and the subscription already committed when the child
    // opens its runtime connection. The first new write is the delivery.
    const keeper = open(dbPath)
    const trace = join(directory, 'sync.trace')
    let syncCalls
    let attempt
    try {
      const child = spawnSync(
        'strace',
        [
          '-qq', '-f', '-P', dbPath + '-wal',
          '-e', 'trace=fsync,fdatasync',
          '-e', 'inject=fdatasync:error=EIO:when=1',
          '-e', 'inject=fsync:error=EIO:when=1',
          '-o', trace,
          process.execPath, fileURLToPath(import.meta.url), '--attempt', dbPath,
        ],
        { encoding: 'utf8', timeout: 15000 },
      )
      if (child.error) throw child.error
      assert.equal(child.status, 0, child.stderr)
      attempt = JSON.parse(child.stdout)
      assert.equal(attempt.outcome.rejected, 1)
      assert.deepEqual(attempt.rejected, ['LOCAL_STORAGE_ERROR'])
      assert.deepEqual(attempt.acknowledged, [])
      const failedSync = /(fdatasync|fsync)\([^)]*\)\s*= -1 EIO.*INJECTED/g
      syncCalls = Array.from(readFileSync(trace, 'utf8').matchAll(failedSync), (m) => m[1])
      assert(syncCalls.length > 0, 'no EIO on the disposable WAL')
    } finally {
      keeper.db.close()
    }
    const recovered = open(dbPath)
    try {
      assert.equal(
        recovered.db.prepare('PRAGMA integrity_check').get().integrity_check,
        'ok',
      )
      const count = (table) =>
        recovered.db.prepare('SELECT count(*) n FROM ' + table).get().n
      const tables = ['inbox', 'jobs', 'local_cursors', 'ack_outbox']
      const afterRestart = tables.map(count)
      const committed = afterRestart[0]
      assert([0, 1].includes(committed))
      assert(afterRestart.every((n) => n === committed))
      const retry = await applyWithReader(recovered)
      assert.equal(retry.outcome.applied, 1 - committed)
      assert.equal(retry.outcome.duplicates, committed)
      const repeat = await applyWithReader(recovered)
      assert.equal(repeat.outcome.duplicates, 1)
      assert.equal(retry.acknowledged.length, committed + 1)
      assert.equal(repeat.acknowledged.length, 1)
      const commitIds = new Set([...retry.acknowledged, ...repeat.acknowledged])
      assert.equal(commitIds.size, 1)
      assert.deepEqual(tables.slice(0, 3).map(count), [1, 1, 1])
      assert.deepEqual(recovered.pending(10), [])
      const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
      return {
        test: 'T-REL-016',
        observedAt: new Date().toISOString(),
        commit: git('rev-parse', 'HEAD'),
        trackedChanges: Boolean(git('status', '--porcelain', '--untracked-files=no')),
        node: process.version,
        sqlite: recovered.db.prepare('SELECT sqlite_version() AS v').get().v,
        journalMode: recovered.db.prepare('PRAGMA journal_mode').get().journal_mode,
        synchronous: recovered.db.prepare('PRAGMA synchronous').get().synchronous,
        strace: execFileSync('strace', ['--version'], { encoding: 'utf8' }).split('\n')[0],
        injectedWalEio: syncCalls,
        failedDelivery: attempt.outcome,
        nackReasons: attempt.rejected,
        afterRestart: Object.fromEntries(tables.map((name, i) => [name, afterRestart[i]])),
        retry: retry.outcome,
        repeat: repeat.outcome,
      }
    } finally {
      recovered.db.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--attempt') {
  const store = open(process.argv[3])
  try {
    process.stdout.write(JSON.stringify(await applyWithReader(store)))
  } finally {
    store.db.close()
  }
} else {
  process.stdout.write(JSON.stringify(await qualify(), null, 2) + '\n')
}
