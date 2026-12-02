import { Buffer } from 'node:buffer'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, URL } from 'node:url'
import process from 'node:process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import { migrateStore, verifyStore } from '@blobbus/db/migrations'

const exec = promisify(execFile)
const script = fileURLToPath(new URL('../src/recovery-cli.ts', import.meta.url))
test('A migrated publisher, reader and control snapshot restores to a separate cluster and retains grants and row contents', async (t) => {
  const pool = new pg.Pool({ user: 'bb_test_migrator' })
  t.after(() => pool.end())
  for (const role of ['control', 'publisher', 'reader'])
    await migrateStore(
      pool,
      role,
      role === 'publisher' ? 11 : role === 'control' ? 16 : undefined,
    )
  await pool.query(
    `INSERT INTO control.users(login,normalized_login,display_name,password_hash,password_parameters,role,status) VALUES('drill','drill','DR synthetic','SYNTHETIC-DIGEST','{}','viewer','DISABLED')`,
  )
  const report = await readFile(
    new URL(
      '../../../infra/evidence/benchmark-lab/summary.json',
      import.meta.url,
    ),
  )
  const measured = JSON.parse(report)
  await pool.query(
    `WITH imported AS (
    INSERT INTO control.benchmark_runs(app_id,stand_digest,result_digest,imported_by,status,completeness,summary,report,artifact_digest)
    SELECT sha256('restore-app'::bytea),sha256('restore-stand'::bytea),decode($1,'hex'),id,'COMPLETED',$2,$3,$4,sha256($4)
    FROM control.users WHERE normalized_login='drill' RETURNING id,app_id,stand_digest,imported_by)
    INSERT INTO control.benchmark_imports(actor_id,idempotency_key,app_id,stand_digest,release_digest,run_ids)
    SELECT imported_by,gen_random_uuid(),app_id,stand_digest,sha256('restore-release'::bytea),ARRAY[id] FROM imported`,
    [
      measured.resultSha256,
      measured.summary.completeness,
      measured.summary,
      report,
    ],
  )
  const work = await mkdtemp(join(tmpdir(), 'bb-restore-export-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const source = fileURLToPath(new URL('../../../', import.meta.url))
  const bundleFile = join(work, 'run.zip')
  await exec('python3', [
    '-B',
    join(source, 'apps/benchmark-runner/analysis/export_core.py'),
    join(source, 'infra/evidence/benchmark-core/W1-01/medium/1'),
    bundleFile,
    '--include-payload',
  ])
  await pool.query(
    `WITH bundle AS (
    INSERT INTO control.benchmark_bundles(run_id,includes_payload,content,digest)
    SELECT id,true,$1,sha256($1) FROM control.benchmark_runs RETURNING id,run_id),
    completed AS (INSERT INTO control.benchmark_exports(actor_id,run_id,idempotency_key,request_digest,includes_payload,reason,status,started_at,finished_at,artifact_id)
    SELECT r.imported_by,r.id,gen_random_uuid(),sha256('drill'::bytea),true,'Restore drill','SUCCEEDED',now(),now(),b.id FROM bundle b JOIN control.benchmark_runs r ON r.id=b.run_id
    RETURNING actor_id,artifact_id)
    INSERT INTO control.benchmark_payload_downloads(actor_id,artifact_id) SELECT actor_id,artifact_id FROM completed`,
    [await readFile(bundleFile)],
  )
  const review = await readFile(
    join(
      source,
      'infra/evidence/benchmark-preflight/dashboard/preflight-allowed.json',
    ),
  )
  const { manifest } = JSON.parse(review)
  const selection = {
    profileId: manifest.scenario,
    seed: String(manifest.seed),
    content: manifest.content,
    fee: manifest.fee,
    preset: 'paired',
    budgetLimitWei: manifest.resources.totalBudgetWei,
    dryRun: true,
    reason: 'Restore drill',
  }
  await pool.query(
    `INSERT INTO control.benchmark_reviews(actor_id,app_id,stand_digest,idempotency_key,selection,request_digest,status,started_at,finished_at,report,report_digest,storage)
    SELECT imported_by,app_id,stand_digest,gen_random_uuid(),$1,sha256('restore-review'::bytea),'SUCCEEDED',now(),now(),$2,sha256($2),'{"state":"UNAVAILABLE","availableBytes":null}'::jsonb FROM control.benchmark_runs`,
    [selection, review],
  )
  const managed = join(source, 'infra/evidence/benchmark-managed')
  async function seedExecution(directory, analysis) {
    const card = JSON.parse(await readFile(join(directory, 'run.json'), 'utf8'))
    const artifact = await readFile(join(directory, 'result.json'))
    assert.deepEqual(JSON.parse(artifact), card.outcome)
    if (analysis) assert.equal(analysis.resultSha256, card.outcome.resultSha256)
    await pool.query(
      `WITH reviewed AS (
       INSERT INTO control.benchmark_reviews(id,actor_id,app_id,stand_digest,idempotency_key,selection,request_digest,status,started_at,finished_at,report,report_digest,storage)
       SELECT $1,imported_by,app_id,stand_digest,gen_random_uuid(),$2,sha256('managed-review'::bytea),'SUCCEEDED',now(),now(),$3,sha256($3),'{"state":"UNAVAILABLE","availableBytes":null}'::jsonb
       FROM control.benchmark_runs RETURNING id,actor_id,app_id,stand_digest
     ), stopped AS (
       INSERT INTO control.benchmark_executions(id,actor_id,app_id,stand_digest,review_id,review_digest,initialized,lifecycle,created_at,started_at,finished_at,progress,outcome,artifact_id,report,report_digest${analysis ? ',analysis' : ''})
       SELECT $4,actor_id,app_id,stand_digest,id,decode($5,'hex'),true,'STOPPED',$6,$7,$8,$9,$10,$11,$12,decode($13,'hex')${analysis ? ',$14' : ''}
       FROM reviewed RETURNING id,actor_id
     ) INSERT INTO control.benchmark_run_commands(run_id,actor_id,action,idempotency_key,request_digest,reason)
       SELECT id,actor_id,action,gen_random_uuid(),sha256(convert_to(action,'UTF8')),'Restore drill'
       FROM stopped CROSS JOIN (VALUES ('BENCHMARK_START'),('BENCHMARK_STOP')) commands(action)`,
      [
        card.reviewId,
        { ...card.selection, dryRun: true, reason: 'Restore drill' },
        Buffer.from(JSON.stringify(card.review) + '\n'),
        card.run.runId,
        card.review.reviewSha256,
        card.run.createdAt,
        card.startedAt,
        card.finishedAt,
        card.progress,
        card.outcome,
        card.artifacts[0].id,
        artifact,
        card.artifacts[0].sha256,
        ...(analysis ? [analysis] : []),
      ],
    )
    return card
  }
  const card = await seedExecution(managed)
  // Upgrade both kinds of populated run, retaining existing export foreign keys.
  await migrateStore(pool, 'control')
  assert.equal(
    (await pool.query('SELECT id FROM control.benchmark_export_targets'))
      .rowCount,
    2,
  )
  const evidence = join(source, 'infra/evidence/benchmark-analysis')
  const importedAnalysis = JSON.parse(
    await readFile(join(evidence, 'reference-analysis.json'), 'utf8'),
  )
  assert.equal(importedAnalysis.resultSha256, measured.resultSha256)
  assert.equal(
    (
      await pool.query(
        "UPDATE control.benchmark_runs SET analysis=$1 WHERE result_digest=decode($2,'hex')",
        [importedAnalysis, measured.resultSha256],
      )
    ).rowCount,
    1,
  )
  const restoredAnalysis = JSON.parse(
    await readFile(
      join(
        source,
        'infra/evidence/benchmark-publication/reference-analysis.json',
      ),
      'utf8',
    ),
  )
  assert.equal(restoredAnalysis.resultSha256, measured.resultSha256)
  assert.equal(
    (
      await pool.query(
        `INSERT INTO control.benchmark_recovered_analysis(run_id,result_digest,analysis)
    SELECT id,result_digest,$1 FROM control.benchmark_runs WHERE result_digest=decode($2,'hex')`,
        [restoredAnalysis, restoredAnalysis.resultSha256],
      )
    ).rowCount,
    1,
  )
  await seedExecution(
    evidence,
    JSON.parse(await readFile(join(evidence, 'analysis.json'), 'utf8')),
  )
  const replay = await readFile(join(managed, 'replay.zip'))
  const proof = JSON.parse(
    await readFile(join(managed, 'verification.json'), 'utf8'),
  )
  assert.equal(proof.cliExport.resultSha256, card.outcome.resultSha256)
  await pool.query(
    `WITH bundle AS (
    INSERT INTO control.benchmark_bundles(run_id,includes_payload,content,digest)
    VALUES ($1,false,$2,decode($3,'hex')) RETURNING run_id,id)
    INSERT INTO control.benchmark_exports(actor_id,run_id,idempotency_key,request_digest,includes_payload,reason,status,started_at,finished_at,artifact_id)
    SELECT e.actor_id,e.id,gen_random_uuid(),sha256('managed-zip'::bytea),false,'Restore managed export','SUCCEEDED',now(),now(),b.id
    FROM bundle b JOIN control.benchmark_executions e ON e.id=b.run_id`,
    [card.run.runId, replay, proof.cliExport.sha256],
  )
  await pool.query(`INSERT INTO publisher.signer_accounts(chain_id,address,initial_nonce,next_nonce,paused_reason)
    VALUES (31337,decode(repeat('3a',20),'hex'),17,18,'UNKNOWN_CONSUMED_NONCE')`)
  await pool.query(`INSERT INTO reader.chain_blocks(chain_id,block_hash,number,parent_hash,timestamp,source_id,canonical,finalized)
    VALUES (31337,decode(repeat('4a',32),'hex'),1,decode(repeat('00',32),'hex'),1,'fixture',TRUE,TRUE)`)
  // The restore fingerprint covers both the forensic bytes and the restricted column grants.
  await pool.query(`WITH ctx AS (
    INSERT INTO reader.contexts(chain_id,registry,app_id,deployment_start_block,protocol_version)
    VALUES(31337,decode(repeat('3a',20),'hex'),decode(repeat('7c',32),'hex'),1,1) RETURNING id
  ), pub AS (
    INSERT INTO reader.publications(context_id,chain_id,block_hash,tx_hash,transaction_index,log_index,transport,publisher,topics,log_data,advertised,receipt_status,direct_call)
    SELECT id,31337,decode(repeat('4a',32),'hex'),sha256('fixture-tx'::bytea),0,0,'BLOB',decode(repeat('3a',20),'hex'),'{}','','{}',true,true FROM ctx RETURNING id
  ), object AS (
    INSERT INTO reader.quarantine_objects(publication_id,kind,object_sha256,raw_bytes)
    SELECT id,'MANIFEST',sha256('invalid-json'::bytea),'invalid-json'::bytea FROM pub RETURNING id,publication_id,object_sha256
  ) INSERT INTO reader.retrieval_observations(publication_id,generation,source_order,source_id,outcome,reason,observed_sha256,quarantine_id)
    SELECT publication_id,1,0,'archive/s3','CORRUPT','ARCHIVE_CORRUPT',object_sha256,id FROM object`)
  await pool.query(`WITH ctx AS (INSERT INTO publisher.contexts(chain_id,registry,app_id,deployment_start_block,protocol_version)
    VALUES(31337,decode(repeat('3a',20),'hex'),decode(repeat('7c',32),'hex'),1,1) RETURNING id)
    INSERT INTO publisher.scheduler_waits(context_id,policy_version,base_revision,wake_at,decision)
    SELECT id,1,1,transaction_timestamp(),'{}' FROM ctx`)
  const env = { ...process.env, PGUSER: 'bb_test_migrator' }
  const first = await exec(process.execPath, [script, 'postgres', 'drill'], {
    env,
    timeout: 60000,
  })
  const result = JSON.parse(first.stdout)
  assert.equal(result.state, 'PASSED')
  assert.match(result.logicalSha256, /^[0-9a-f]{64}$/)
  assert.ok(result.restoreAndVerifyMs > 0)
  assert.equal(
    (first.stdout + first.stderr).includes('SYNTHETIC-DIGEST'),
    false,
  )
  const directory = await mkdtemp(join(tmpdir(), 'bb-pg-restore-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const key = join(directory, 'key')
  await writeFile(key, randomBytes(32).toString('hex'), { mode: 0o600 })
  const command = async (args, environment) =>
    JSON.parse(
      (
        await exec(process.execPath, [script, 'postgres', ...args], {
          env: environment,
          timeout: 60000,
        })
      ).stdout,
    )
  const retained = await command(
    ['create', '--key-file', key, '--output', directory],
    env,
  )
  assert.equal(retained.logicalSha256, result.logicalSha256)
  const members = await readdir(retained.path)
  assert.deepEqual(members.sort(), ['database.gcm', 'manifest.json'])
  for (const member of members) {
    const data = await readFile(join(retained.path, member))
    assert.equal(data.includes('SYNTHETIC-DIGEST'), false)
  }
  const upgraded = await migrateStore(pool, 'publisher')
  assert.equal(upgraded.previousVersion, 11)
  assert.ok(upgraded.version >= 20)
  assert.equal(upgraded.applied, upgraded.version - upgraded.previousVersion)
  await verifyStore(pool, 'publisher')
  await pool.query(
    "UPDATE publisher.signer_accounts SET paused_reason='RECONCILE_REQUIRED'",
  )
  const changed = JSON.parse(
    (
      await exec(process.execPath, [script, 'postgres', 'drill'], {
        env,
        timeout: 60000,
      })
    ).stdout,
  )
  assert.notEqual(changed.logicalSha256, result.logicalSha256)
  const detached = {
    PATH: process.env.PATH,
    // Only the destination transport is retained. No source credential is passed.
    ...(process.env.BB_PG_RESTORE_TRANSPORT
      ? { BB_PG_RESTORE_TRANSPORT: process.env.BB_PG_RESTORE_TRANSPORT }
      : {}),
  }
  const args = [
    '--key-file',
    key,
    '--sha256',
    retained.sha256,
    '--bundle',
    retained.path,
  ]
  const restored = await command(
    ['restore', ...args, '--output', directory],
    detached,
  )
  assert.equal(restored.logicalSha256, result.logicalSha256)
  assert.equal(restored.publisherMigrationRequired, true)
  assert.deepEqual((await readdir(restored.path)).sort(), ['data', 'reader-evidence.jsonl'])
  const readerEvidence = (await readFile(join(restored.path, 'reader-evidence.jsonl'), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line))
  assert.equal(readerEvidence[0].logicalSha256, restored.logicalSha256)
  assert.equal(readerEvidence.at(-1).type, 'END')
  assert.equal(
    (await readFile(join(restored.path, 'data', 'PG_VERSION'), 'utf8')).trim(),
    (await exec('pg_config', ['--version'])).stdout.match(
      /PostgreSQL (\d+)/,
    )[1],
  )
  assert.equal(
    (await readFile(join(restored.path, 'data', 'pg_hba.conf'), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .every((line) => line.endsWith('reject')),
    true,
  )
  assert.equal(
    (await readdir(join(restored.path, 'data'))).includes('postmaster.pid'),
    false,
  )
  const before = (await readdir(directory)).sort()
  const file = join(retained.path, 'database.gcm'),
    damaged = await readFile(file)
  damaged[0] ^= 1
  await writeFile(file, damaged)
  await assert.rejects(
    command(['restore', ...args, '--output', directory], detached),
    /POSTGRES_BACKUP_FAILED/,
  )
  assert.deepEqual((await readdir(directory)).sort(), before)
  await assert.rejects(
    exec(process.execPath, [script, 'postgres', 'drill'], {
      env: { ...env, PGUSER: 'bb_test_reader' },
      timeout: 15000,
    }),
  )
  if (process.env.BB_TEST_PG_TRANSPORT === 'tcp') {
    const hba = join(process.env.BB_TEST_PG_DATA_DIR, 'pg_hba.conf')
    const original = await readFile(hba)
    const unsafePass = join(work, 'unsafe.pgpass')
    await writeFile(unsafePass, await readFile(process.env.PGPASSFILE), { mode: 0o644 })
    await chmod(unsafePass, 0o644)
    await assert.rejects(
      command(['drill'], { ...env, PGPASSFILE: unsafePass }),
      /POSTGRES_CAPTURE_FAILED/,
    )
    await assert.rejects(
      command(['drill'], { ...env, PGHOST: 'localhost' }),
      /POSTGRES_CAPTURE_FAILED/,
    )
    // Deliberately misconfigure only this disposable source fixture. Native
    // capture must reject host-trust even when a password file is available.
    const reload = () => exec('pg_ctl', ['-D', process.env.BB_TEST_PG_DATA_DIR, 'reload'])
    try {
      await writeFile(hba, 'host all all 127.0.0.1/32 trust\n')
      await reload()
      let refused = false
      for (let i = 0; i < 40 && !refused; i++) {
        try {
          await exec('psql', ['-XqAtw', '-c', 'SELECT 1'], { env })
          await delay(25)
        } catch (error) {
          assert.match(error.stderr, /authentication method requirement.*failed|server did not request authentication/)
          refused = true
        }
      }
      assert.equal(refused, true, 'libpq must enforce SCRAM against a trust listener')
      await assert.rejects(command(['drill'], env), /POSTGRES_CAPTURE_FAILED/)
    } finally {
      await writeFile(hba, original)
      await reload()
      let ready = false
      for (let i = 0; i < 40 && !ready; i++) {
        try {
          await exec('psql', ['-XqAtw', '-c', 'SELECT 1'], { env })
          ready = true
        } catch { await delay(25) }
      }
      assert.equal(ready, true)
      await rm(unsafePass)
    }
  }
  await pool.query("SELECT setval('publisher.scheduler_waits_id_seq',1,false)")
  await assert.rejects(
    command(['create', '--output', directory, '--key-file', key], env),
    /POSTGRES_(BACKUP|RESTORE)_FAILED/,
  )
  assert.deepEqual((await readdir(directory)).sort(), before)
  t.diagnostic(JSON.stringify(result))
})
