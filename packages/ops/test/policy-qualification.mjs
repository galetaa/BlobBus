import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import { readDispatchFees } from '@blobbus/config/dispatch-fees'
import {
  claimSender,
  provisionSender,
} from '../../../apps/publisher/dist/sender-account.js'

export async function bindTestSender(state, context, sender) {
  const owner = new pg.Pool({
    connectionString: await readFile(
      join(state.credentials, 'migrator.url'),
      'utf8',
    ),
  })
  try {
    const fees = readDispatchFees(sender.feesFile, sender.feesSha256)
    return await provisionSender(
      owner,
      context,
      sender.payer,
      sender.initialNonce,
      sender.totalBudgetWei,
      fees,
    )
  } finally {
    await owner.end()
  }
}

// Hold the disposable payer's lease while the gateway starts. This lets the
// test observe the SUBMITTED interval even when the dashboard starts slowly.
export async function startWithObserver(state, accountId, start) {
  const db = new pg.Pool({
    connectionString: await readFile(
      join(state.credentials, 'publisher.url'),
      'utf8',
    ),
  })
  const worker = randomUUID()
  try {
    const lease = await claimSender(db, accountId, worker, 120000)
    assert.ok(lease)
    try {
      return await start()
    } finally {
      const released = await db.query(
        'UPDATE publisher.signer_accounts SET lease_owner=NULL,lease_until=NULL WHERE id=$1 AND lease_owner=$2 AND fencing_token=$3 AND lease_until>clock_timestamp()',
        [accountId, worker, lease.token],
      )
      assert.equal(released.rowCount, 1)
    }
  } finally {
    await db.end()
  }
}

export function policyQualification(origin, cookie, csrf, appId) {
  const read = async (path) => {
    const r = await globalThis.fetch(origin + '/bff/v1/' + path, {
      headers: { cookie },
    })
    assert.equal(r.status, 200, path)
    return r.json()
  }
  async function command(path, body) {
    const r = await globalThis.fetch(
      origin + '/bff/v1/policy-versions' + path,
      {
        method: 'POST',
        headers: {
          origin,
          cookie,
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          appId,
          reason: 'Проверка денежной политики в приватной сети',
          ...body,
        }),
      },
    )
    assert.equal(r.status, 202, path)
    const accepted = await r.json()
    for (let i = 0; i < 100; i++) {
      const op = await read('policy-operations/' + accepted.operationId)
      if (op.status === 'SUCCEEDED') return op
      assert.equal(op.status, 'PENDING')
      await delay(100)
    }
    assert.fail('Policy operation did not complete')
  }
  const budget = async () => (await read('sender-budget')).budget
  return {
    budget,
    attempt: (id) => read('attempts/' + id),
    reconciliation: (id) => read('attempts/operations/' + id),
    async observeSubmission(familyId) {
      let selected
      for (let i = 0; i < 600; i++) {
        selected = (await read('attempts')).items.find(
          (t) => t.familyId === familyId,
        )
        if (selected) break
        await delay(100)
      }
      assert.ok(selected, 'No recoverable attempt for the flush family')
      const body = {
        appId,
        expectedRevision: selected.revision,
        reason: 'Проверка сохранённой отправки в приватной сети',
      }
      const response = await globalThis.fetch(
        origin + '/bff/v1/attempts/' + selected.attemptId + '/reconcile',
        {
          method: 'POST',
          headers: {
            origin,
            cookie,
            'content-type': 'application/json',
            'x-csrf-token': csrf,
            'idempotency-key': randomUUID(),
          },
          body: JSON.stringify(body),
        },
      )
      assert.equal(response.status, 202)
      const accepted = await response.json()
      for (let i = 0; i < 240; i++) {
        const op = await read('attempts/operations/' + accepted.operationId)
        if (op.status === 'SUCCEEDED') {
          assert.equal(op.result.txHash, selected.txHash)
          assert.equal(op.attemptId, selected.attemptId)
          return { selected, operation: op }
        }
        assert.equal(op.status, 'PENDING', op.error)
        await delay(250)
      }
      assert.fail('Reconciliation did not finish')
    },
    async runtime(action, target) {
      const before = await read('scheduler/runtime')
      const response = await globalThis.fetch(
        origin + '/bff/v1/runtime/' + action,
        {
          method: 'POST',
          headers: {
            origin,
            cookie,
            'content-type': 'application/json',
            'x-csrf-token': csrf,
            'idempotency-key': randomUUID(),
          },
          body: JSON.stringify({
            appId,
            target,
            expectedRevision: before.revision,
            reason: 'Проверка управления отправителем в приватной сети',
          }),
        },
      )
      assert.equal(response.status, 202)
      const accepted = await response.json()
      for (let i = 0; i < 120; i++) {
        const op = await read('runtime/operations/' + accepted.operationId)
        if (op.status === 'SUCCEEDED') return op
        assert.equal(op.status, 'PENDING', op.error)
        await delay(250)
      }
      assert.fail('Runtime operation did not complete')
    },
    async activate(changes) {
      const before = await budget()
      const current = await read('policy-versions/current')
      const limits = { ...before.limits, ...changes }
      const draft = await command('', {
        baseVersion: current.version,
        expectedRevision: current.revision,
        changes: { money: limits },
      })
      const verified = await command('/' + draft.version + '/validate', {
        expectedRevision: draft.revision,
      })
      const activated = await command('/' + draft.version + '/activate', {
        expectedRevision: verified.revision,
        expectedActiveVersion: current.version,
      })
      const active = await budget()
      assert.deepEqual(active.limits, limits)
      assert.equal(active.version, activated.version)
      return active
    },
  }
}
