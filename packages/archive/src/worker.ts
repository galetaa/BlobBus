import { telemetryFromEnvironment, workerMetrics } from '@blobbus/observability/telemetry'
import { publisherCollector, readerCollector } from '@blobbus/observability/collectors'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Pool } from 'pg'
import { pinnedDeployment } from '@blobbus/chain'
import type { ApplicationManifest } from '@blobbus/config'
import { ArchiveError, openArchive, type BlobArchive } from './index.js'
type Store = 'reader' | 'publisher'
interface Material {
  bytes: Uint8Array
  versionedHash: string
  commitment: string
  proof: string
}
type Load = (id: string) => Promise<Material>
export async function archiveTick(
  db: Pool,
  store: Store,
  ctx: string,
  archive: Pick<BlobArchive, 'put'>,
  load: Load,
) {
  if (store !== 'reader' && store !== 'publisher')
    throw new Error('INVALID_ARCHIVE_STORE')
  const table = store + '.archive_jobs',
    worker = randomUUID()
  const {
    rows: [job],
  } = await db.query(
    `WITH due AS (SELECT content_id FROM ${table} WHERE context_id=$1 AND
    ((state IN ('RETRY','PENDING') AND next_attempt_at<=clock_timestamp()) OR (state='IN_PROGRESS' AND lease_until<=clock_timestamp()))
    ORDER BY next_attempt_at,content_id LIMIT 1 FOR UPDATE SKIP LOCKED)
    UPDATE ${table} j SET state='IN_PROGRESS',lease_owner=$2,lease_until=clock_timestamp()+interval '120 seconds',attempts=attempts+1
    FROM due WHERE j.content_id=due.content_id RETURNING j.content_id,j.attempts`,
    [ctx, worker],
  )
  if (!job) return { state: 'IDLE' }
  let sha: Buffer | null = null,
    reason: string | null = null
  try {
    const m = await load(job.content_id)
    const receipt = await archive.put(
      m.versionedHash,
      m.bytes,
      m.commitment,
      m.proof,
    )
    sha = Buffer.from(receipt.sha256, 'hex')
  } catch (e) {
    reason = e instanceof ArchiveError ? e.code : 'ARCHIVE_MATERIAL_UNAVAILABLE'
  }
  const state = sha ? 'AVAILABLE' : 'RETRY'
  const saved = await db.query(
    `UPDATE ${table} SET state=$4,object_sha256=$5::bytea,verified_at=CASE WHEN $5::bytea IS NOT NULL THEN clock_timestamp() END,
    last_reason=$6,lease_until=NULL,lease_owner=NULL,next_attempt_at=clock_timestamp()+least(300,1<<least(9,attempts)::integer)*interval '1 second'
    WHERE content_id=$1 AND lease_owner=$2 AND attempts=$3 AND lease_until>clock_timestamp()`,
    [job.content_id, worker, job.attempts, state, sha, reason],
  )
  if (saved.rowCount !== 1) throw new Error('ARCHIVE_LEASE_LOST')
  return { state, contentId: String(job.content_id), reason }
}
export async function runArchive(
  db: Pool,
  store: Store,
  ctx: string,
  app: ApplicationManifest,
  env: (n: string) => string,
  loop: boolean,
  load: Load,
) {
  if (store !== 'reader' && store !== 'publisher')
    throw new Error('INVALID_ARCHIVE_STORE')
  const deployment = pinnedDeployment(app, env)
  const match = await db.query(
    `SELECT 1 FROM ${store}.contexts WHERE id=$1 AND chain_id=$2 AND registry=$3 AND app_id=$4 AND deployment_start_block=$5`,
    [
      ctx,
      deployment.chainId,
      Buffer.from(app.domain.verifyingContract.slice(2), 'hex'),
      Buffer.from(app.appId.slice(2), 'hex'),
      deployment.firstScanBlock,
    ],
  )
  if (!match.rowCount) throw new Error('CONTEXT_MISMATCH')
  const archive = openArchive(
    env('BB_ARCHIVE_CONFIG_FILE'),
    env('BB_ARCHIVE_WRITER_KEY_FILE'),
    {
      genesisHash: deployment.genesisHash,
      appId: app.appId,
      registry: app.domain.verifyingContract,
    },
  )
  let stopping = false
  const stop = () => {
    stopping = true
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const telemetry = telemetryFromEnvironment('archive', store === 'publisher' ? publisherCollector(db, ctx) : readerCollector(db, ctx))
  let closeMetrics: (() => Promise<void>) | undefined
  try {
    closeMetrics = await workerMetrics(telemetry)
    do {
      const result = await telemetry.span('archive.write', { app_id: app.appId }, () => archiveTick(db, store, ctx, archive, load))
      console.log(JSON.stringify(result))
      if (loop && !stopping && result.state === 'IDLE') await sleep(1000)
    } while (loop && !stopping)
  } finally {
    archive.close()
    await closeMetrics?.()
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
}
