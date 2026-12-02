// The parent starts a private socket or loopback/SCRAM cluster and stops it after verification.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import { cloudTransaction } from '@blobbus/db/cloud'
import { verifyStore } from '@blobbus/db/migrations'

const admin = new pg.Pool({ max: 1 })
const password = randomBytes(32).toString('hex')
const runtime = new pg.Pool({ max: 1, user: 'bb_restore_probe', password })
try {
  const { rows: provision } = await admin.query(
    "SELECT format('CREATE ROLE bb_restore_probe LOGIN IN ROLE bb_cloud_app PASSWORD %L', $1::text) AS statement",
    [password],
  )
  await admin.query(provision[0].statement)
  await verifyStore(runtime, 'bb_cloud')
  const { rows } = await admin.query(
    `SELECT m.workspace_id,m.installation_id,m.local_user_id,m.local_epoch,p.revision,
      ARRAY(SELECT '0x'||encode(a.app_id,'hex') FROM bb_cloud.workspace_apps a
            WHERE a.workspace_id=m.workspace_id) AS apps
     FROM bb_cloud.memberships m JOIN bb_cloud.profiles p USING(workspace_id,local_user_id)
     WHERE m.status='ACTIVE' ORDER BY m.workspace_id,m.local_user_id LIMIT 1`,
  )
  const noRows = async (client) => {
    for (const table of [
      'profiles',
      'memberships',
      'saved_views',
      'event_notes',
      'operation_receipts',
      'audit',
      'workspaces',
      'workspace_apps',
    ]) {
      assert.equal(
        (await client.query('SELECT 1 FROM bb_cloud.' + table + ' LIMIT 1'))
          .rowCount,
        0,
      )
    }
  }
  await noRows(runtime)
  if (rows.length) {
    const sample = rows[0],
      installation = {
        id: sample.installation_id,
        appIds: sample.apps,
        moderationWorkspaceIds: [],
        chainId: '1',
        registry: '0x' + '00'.repeat(20),
      },
      actor = {
        userId: sample.local_user_id,
        role: 'viewer',
        appIds: sample.apps,
        membershipEpoch: sample.local_epoch,
      }
    const receipt = (
      await admin.query(
        `SELECT operation_id,idempotency_key,result_revision FROM bb_cloud.operation_receipts
       WHERE workspace_id=$1 AND actor_id=$2 AND (app_id IS NULL OR '0x'||encode(app_id,'hex')=ANY($3::text[]))
       ORDER BY created_at DESC,operation_id LIMIT 1`,
        [sample.workspace_id, actor.userId, sample.apps],
      )
    ).rows[0]
    await cloudTransaction(
      runtime,
      installation,
      actor,
      sample.workspace_id,
      async (c) => {
        assert.deepEqual(
          (
            await c.query(
              'SELECT local_user_id,revision FROM bb_cloud.profiles WHERE workspace_id=$1',
              [sample.workspace_id],
            )
          ).rows,
          [{ local_user_id: actor.userId, revision: sample.revision }],
        )
        if (receipt)
          assert.deepEqual(
            (
              await c.query(
                'SELECT operation_id,idempotency_key,result_revision FROM bb_cloud.operation_receipts WHERE actor_id=$1 AND idempotency_key=$2',
                [actor.userId, receipt.idempotency_key],
              )
            ).rows,
            [receipt],
          )
      },
    )
    await cloudTransaction(
      runtime,
      installation,
      { ...actor, userId: randomUUID() },
      null,
      noRows,
    )
    await noRows(runtime)
  }
} finally {
  await runtime.end()
  try {
    await admin.query('DROP ROLE IF EXISTS bb_restore_probe')
  } finally {
    await admin.end()
  }
}
