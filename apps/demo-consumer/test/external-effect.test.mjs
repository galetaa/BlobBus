import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { URL } from 'node:url'
import { migrateConsumer, transaction } from '../dist/database.js'
import { dispatchEffect } from '../examples/dispatch-effect.mjs'
import { delivery, events, open } from './support.mjs'

async function startSink(path, deduplicates, dropResponse, port = 0) {
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS effects(id TEXT PRIMARY KEY,command_key TEXT UNIQUE,body TEXT NOT NULL) STRICT`)
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    const key = deduplicates ? req.headers['idempotency-key'] : null
    if (
      req.method !== 'POST' ||
      req.url !== '/effects' ||
      (deduplicates && typeof key !== 'string')
    ) {
      res.writeHead(400).end()
      return
    }
    const result = transaction(db, () => {
      const prior = db
        .prepare('SELECT id,body FROM effects WHERE command_key=?')
        .get(key)
      if (prior) return prior.body === body ? prior.id : null
      const id = randomUUID()
      db.prepare('INSERT INTO effects VALUES(?,?,?)').run(id, key, body)
      return id
    })
    if (!result) {
      res.writeHead(409).end()
      return
    }
    if (dropResponse) {
      res.destroy()
      return
    } // downstream committed first
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({ receiptId: result, eventId: JSON.parse(body).eventId }),
    )
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return {
    db,
    port: server.address().port,
    close: async () => {
      const done = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await done
      db.close()
    },
  }
}

test('T-REL-011 lost HTTP response after a downstream commit, with and without a durable idempotency key', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'bb-external-effect-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sql = await readFile(
    new URL('../examples/job-created-effect.sql', import.meta.url),
    'utf8',
  )
  const results = []
  for (const deduplicates of [true, false]) {
    const local = join(root, 'local-' + deduplicates),
      remote = join(root, 'sink-' + deduplicates)
    migrateConsumer(local)
    let app = open(local)
    let sink = await startSink(remote, deduplicates, true)
    try {
      app.db.exec(sql)
      const item = await delivery(events[0])
      app.db.exec(
        "CREATE TRIGGER fail_ack BEFORE INSERT ON ack_outbox BEGIN SELECT RAISE(ABORT,'injected'); END",
      )
      await assert.rejects(app.apply(item), /injected/)
      for (const table of [
        'inbox',
        'jobs',
        'effect_outbox',
        'local_cursors',
        'ack_outbox',
      ])
        assert.equal(
          app.db.prepare('SELECT count(*) AS n FROM ' + table).get().n,
          0,
        )
      app.db.exec('DROP TRIGGER fail_ack')
      assert.equal(await app.apply(item), 'APPLIED')
      const key = app.db
        .prepare('SELECT command_key FROM effect_outbox')
        .get().command_key
      const target = { origin: 'http://127.0.0.1:' + sink.port, deduplicates }
      assert.deepEqual(await dispatchEffect(app.db, key, target), {
        state: 'UNKNOWN',
      })
      assert.equal(
        sink.db.prepare('SELECT count(*) AS n FROM effects').get().n,
        1,
      )
      const port = sink.port
      await sink.close()
      sink = undefined
      app.db.close()
      app = undefined
      app = open(local)
      sink = await startSink(remote, deduplicates, false, port)
      assert.equal(await app.apply(await delivery(events[0])), 'DUPLICATE')
      await assert.rejects(
        dispatchEffect(app.db, key, { ...target, deduplicates: !deduplicates }),
        /SINK_PROFILE_MISMATCH/,
      )
      const outcome = await dispatchEffect(app.db, key, target)
      const repeated = await dispatchEffect(app.db, key, target)
      assert.deepEqual(repeated, outcome)
      const localRow = app.db
        .prepare(
          'SELECT state,attempts,receipt_id FROM effect_outbox WHERE command_key=?',
        )
        .get(key)
      const remoteRows = sink.db.prepare('SELECT id FROM effects').all()
      assert.equal(remoteRows.length, 1)
      assert.equal(localRow.attempts, deduplicates ? 2 : 1)
      assert.equal(localRow.state, deduplicates ? 'CONFIRMED' : 'UNKNOWN')
      assert.equal(localRow.receipt_id, deduplicates ? remoteRows[0].id : null)
      results.push({
        deduplicates,
        eventId: item.eventId,
        afterLostResponse: 'UNKNOWN',
        afterRestart: outcome.state,
        clientAttempts: localRow.attempts,
        localJobs: app.db.prepare('SELECT count(*) AS n FROM jobs').get().n,
        observedRemoteEffects: remoteRows.length,
        redelivery: 'DUPLICATE',
        localRollbackVerified: true,
      })
    } finally {
      app?.db.close()
      await sink?.close()
    }
  }
  if (process.env.BB_EFFECT_EVIDENCE)
    await writeFile(
      process.env.BB_EFFECT_EVIDENCE,
      JSON.stringify(
        {
          test: 'T-REL-011',
          environment:
            'loopback HTTP, independent SQLite WAL stores reopened after response loss',
          results,
        },
        null,
        2,
      ) + '\n',
      { flag: 'wx' },
    )
})
