import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'
import pg from 'pg'
import { WorkspaceCloud } from '../dist/cloud.js'

const run = promisify(execFile)
const cli = fileURLToPath(
  new URL('../../../packages/ops/src/recovery-cli.ts', import.meta.url),
)
export async function verifyCloudRecovery({
  admin,
  ctx,
  workspace,
  viewer,
  secret,
  winner,
  winningKey,
  first,
}) {
  const work = await mkdtemp(join(tmpdir(), 'bb-cloud-recovery-'))
  try {
    const pass = randomBytes(32).toString('hex')
    await admin.query("ALTER ROLE test_ws_migration PASSWORD '" + pass + "'")
    const env = {
      ...process.env,
      PGHOST: 'localhost',
      PGUSER: 'test_ws_migration',
      PGDATABASE: 'cloud_workspace',
      PGSSLROOTCERT: join(process.env.PGHOST, 'ca.pem'),
      PGPASSFILE: join(work, 'source.pass'),
    }
    await writeFile(
      env.PGPASSFILE,
      `localhost:${env.PGPORT}:cloud_workspace:test_ws_migration:${pass}\n`,
      { mode: 0o600 },
    )
    const key = join(work, 'key')
    await writeFile(key, randomBytes(32).toString('hex'), { mode: 0o600 })
    const create = ['create', '--output', work, '--key-file', key]
    async function command(store, args, environment = env) {
      const { stdout } = await run(process.execPath, [cli, store, ...args], {
        env: environment,
      })
      return JSON.parse(stdout)
    }
    await assert.rejects(
      command('cloud', create, {
        ...env,
        PGSSLROOTCERT: join(process.env.PGHOST, 'data/server.crt'),
      }),
      /POSTGRES_CAPTURE_FAILED/,
    )
    const started = Date.now()
    const created = await command('cloud', create)
    assert.deepEqual((await readdir(created.path)).sort(), [
      'database.gcm',
      'manifest.json',
    ])
    assert.equal(
      JSON.parse(await readFile(join(created.path, 'manifest.json'), 'utf8'))
        .format,
      'blobbus-cloud-backup-v1',
    )
    const createdAt = Date.now()
    const opts = [
      '--bundle',
      created.path,
      '--sha256',
      created.sha256,
      '--key-file',
      key,
    ]
    await assert.rejects(command('postgres', ['verify', ...opts]))
    const wrongKey = join(work, 'wrong-key')
    await writeFile(wrongKey, randomBytes(32).toString('hex'), { mode: 0o600 })
    await assert.rejects(
      command('cloud', ['verify', ...opts.slice(0, -1), wrongKey]),
    )
    const verified = await command('cloud', ['verify', ...opts])
    assert.equal(verified.logicalSha256, created.logicalSha256)
    const beforeRestore = Date.now()
    const restored = await command('cloud', [
      'restore',
      ...opts,
      '--output',
      work,
    ])
    const restoreMs = Date.now() - beforeRestore
    assert.equal(restored.logicalSha256, created.logicalSha256)
    const data = join(restored.path, 'data'),
      bin = (await run('pg_config', ['--bindir'])).stdout.trim(),
      pgctl = join(bin, 'pg_ctl')
    assert.match(
      await readFile(join(data, 'pg_hba.conf'), 'utf8'),
      /local all all reject/,
    )
    // Only this disposable drill instance accepts its owner and scoped test login by private socket.
    await writeFile(
      join(data, 'pg_hba.conf'),
      'local bb_drill bb_restore_admin trust\nlocal bb_drill cloud_drill_runtime trust\n',
    )
    await run(pgctl, [
      '-D',
      data,
      '-w',
      '-l',
      join(work, 'isolated.log'),
      'start',
    ])
    const options = { host: data, port: 5432, database: 'bb_drill', max: 1 }
    const owner = new pg.Pool({ ...options, user: 'bb_restore_admin' }),
      runtime = new pg.Pool({ ...options, user: 'cloud_drill_runtime' })
    try {
      assert.deepEqual(
        (
          await owner.query(
            "SELECT rolname FROM pg_roles WHERE rolname LIKE 'test_ws_%'",
          )
        ).rows,
        [],
      )
      assert.equal(
        (
          await owner.query(
            "SELECT to_regnamespace('control') IS NULL AS isolated",
          )
        ).rows[0].isolated,
        true,
      )
      await owner.query(
        'CREATE ROLE cloud_drill_runtime LOGIN IN ROLE bb_cloud_app',
      )
      const cloud = new WorkspaceCloud(runtime, ctx, secret),
        actor = { userId: viewer, role: 'viewer', appIds: ctx.appIds }
      const original = await cloud.profile(actor, workspace)
      assert.equal(original.revision, '2')
      assert.equal(original.displayName, winner.displayName)
      const replay = await cloud.updateProfile(
        actor,
        workspace,
        winningKey,
        winner,
      )
      assert.equal(replay.operationId, first.operationId)
      assert.equal(replay.revision, '2')
      await assert.rejects(
        cloud.profile({ ...actor, userId: randomUUID() }, workspace),
        /WORKSPACE_NOT_FOUND/,
      )
      await assert.rejects(
        cloud.updateProfile(actor, workspace, randomUUID(), winner),
        /REVISION_CONFLICT/,
      )
      const updated = await cloud.updateProfile(
        actor,
        workspace,
        randomUUID(),
        {
          ...winner,
          expectedRevision: '2',
          displayName: 'Изолированное восстановление',
        },
      )
      assert.equal(updated.revision, '3')
      assert.equal(
        (
          await admin.query(
            'SELECT revision FROM bb_cloud.profiles WHERE workspace_id=$1 AND local_user_id=$2',
            [workspace, viewer],
          )
        ).rows[0].revision,
        2,
      )
      if (process.env.BB_CLOUD_RESTORE_EVIDENCE)
        await writeFile(
          process.env.BB_CLOUD_RESTORE_EVIDENCE,
          JSON.stringify(
            {
              mode: 'LOCAL_POSTGRESQL_TLS_ISOLATED_RESTORE',
              cutoff: created.cutoff,
              logicalSha256: created.logicalSha256,
              sourceConnection: 'verify-full',
              sourceSchemas: ['bb_cloud'],
              snapshotRevision: '2',
              isolatedRevision: updated.revision,
              sourceRevisionAfterDrill: '2',
              operationId: replay.operationId,
              restoredReceiptMatches: true,
              foreignActor: 'WORKSPACE_NOT_FOUND',
              staleMutation: 'REVISION_CONFLICT',
              createIncludingVerifyMs: createdAt - started,
              restoreAndVerifyMs: restoreMs,
              providerQualification: 'PENDING',
            },
            null,
            2,
          ) + '\n',
        )
    } finally {
      await runtime.end()
      await owner.end()
      await run(pgctl, ['-D', data, '-m', 'fast', '-w', 'stop'])
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
