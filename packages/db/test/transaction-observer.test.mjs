import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { inTransaction } from '../dist/transaction.js'
import { cloudTransaction, observeCloudTransactions } from '../dist/cloud.js'

function client(failCommit = false) {
  const statements = [], releases = []
  return {
    statements, releases,
    async query(sql) {
      statements.push(sql)
      if (failCommit && sql === 'COMMIT') throw new Error('lost commit response')
      return { rows: [] }
    },
    release(discard) { releases.push(discard) },
  }
}

test('transaction observations measure acquisition separately and acknowledge only successful commit', async () => {
  const c = client(), gate = Promise.withResolvers(), observations = []
  const transaction = inTransaction({ connect: () => gate.promise }, async () => 'saved', {
    acquired: (seconds, succeeded) => observations.push({ seconds, succeeded }),
    committed: () => observations.push({ committed: true, statements: [...c.statements] }),
  })
  await setTimeout(20)
  assert.deepEqual(observations, [])
  gate.resolve(c)
  assert.equal(await transaction, 'saved')
  assert(observations[0].seconds >= 0.01)
  assert.equal(observations[0].succeeded, true)
  assert.deepEqual(observations[1], { committed: true, statements: ['BEGIN', 'COMMIT'] })
  assert.deepEqual(c.releases, [false])
})

test('failed acquisition and unknown commit cannot advance a successful-commit observation', async () => {
  const acquisitions = [], commits = []
  const observer = {
    acquired: (seconds, succeeded) => acquisitions.push({ seconds, succeeded }),
    committed: () => commits.push(true),
  }
  await assert.rejects(inTransaction({ connect: async () => { throw new Error('connection failed') } }, async () => {}, observer), /connection failed/)
  assert.equal(acquisitions.length, 1)
  assert.equal(acquisitions[0].succeeded, false)
  assert(acquisitions[0].seconds >= 0)
  const c = client(true)
  await assert.rejects(inTransaction({ connect: async () => c }, async () => {}, observer), /COMMIT_OUTCOME_UNKNOWN/)
  assert.equal(acquisitions[1].succeeded, true)
  assert.deepEqual(c.statements, ['BEGIN', 'COMMIT', 'ROLLBACK'])
  assert.deepEqual(c.releases, [true])
  assert.deepEqual(commits, [])
})

test('rollback and throwing telemetry never change the transaction result or cause a second commit', async () => {
  const c = client()
  let commits = 0
  await assert.rejects(inTransaction({ connect: async () => c }, async () => { throw new Error('rejected mutation') }, {
    committed: () => { commits++ },
  }), /rejected mutation/)
  assert.equal(commits, 0)
  assert.deepEqual(c.statements, ['BEGIN', 'ROLLBACK'])
  const success = client(), invoked = []
  assert.equal(await inTransaction({ connect: async () => success }, async () => 42, {
    acquired: () => { invoked.push('acquired'); throw new Error('TELEMETRY_CANARY') },
    committed: () => { invoked.push('committed'); throw new Error('TELEMETRY_CANARY') },
  }), 42)
  assert.deepEqual(invoked, ['acquired', 'committed'])
  assert.deepEqual(success.statements, ['BEGIN', 'COMMIT'])
  assert.deepEqual(success.releases, [false])
})

test('out-of-order cloud observer detach cannot resurrect a closed registration', async () => {
  const calls = []
  const pool = { connect: async () => { throw new Error('OFFLINE') } }
  const installation = { appIds: [], moderationWorkspaceIds: [] }
  const identity = { appIds: [], role: 'viewer' }
  const probe = () => assert.rejects(cloudTransaction(pool, installation, identity, null, async () => {}), /OFFLINE/)
  const detachA = observeCloudTransactions(pool, { acquired: () => calls.push('A') })
  await probe()
  const detachB = observeCloudTransactions(pool, { acquired: () => calls.push('B') })
  await probe()
  detachA()
  await probe()
  assert.deepEqual(calls, ['A', 'B', 'B'])
  detachB()
  await probe()
  detachA()
  detachB()
  await probe()
  assert.deepEqual(calls, ['A', 'B', 'B'])
})

test('cloud observers restore only still-active registrations and each token detaches independently', async () => {
  const calls = []
  const pool = { connect: async () => { throw new Error('OFFLINE') } }
  const probe = () => assert.rejects(cloudTransaction(pool, { appIds: [], moderationWorkspaceIds: [] }, { appIds: [], role: 'viewer' }, null, async () => {}), /OFFLINE/)
  const observer = { acquired: () => calls.push('A') }
  const detachA = observeCloudTransactions(pool, observer)
  const detachSameA = observeCloudTransactions(pool, observer)
  const detachB = observeCloudTransactions(pool, { acquired: () => calls.push('B') })
  await probe()
  detachB()
  await probe()
  detachA()
  await probe()
  detachSameA()
  await probe()
  assert.deepEqual(calls, ['B', 'A', 'A'])
  const detachC = observeCloudTransactions(pool, { acquired: () => calls.push('C') })
  detachSameA()
  await probe()
  detachC()
  await probe()
  assert.deepEqual(calls, ['B', 'A', 'A', 'C'])
})
