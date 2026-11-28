import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, rm, stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { FastifyInstance } from 'fastify'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { benchmarkArtifact, fingerprint } from '@blobbus/config/benchmark-view'
import { AuthError } from './password.js'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const execute = promisify(execFile)
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const entry = z.object({
  source: z
    .string()
    .regex(
      /^infra\/evidence\/benchmark-core\/W[1-5]-[a-z\d-]+\/(low|medium|high)\/\d+$/i,
    ),
  sha256: fingerprint,
  byteLength: z.string().regex(/^\d{1,8}$/),
  resultSha256: fingerprint,
  requiresPayloadScope: z.boolean(),
})
async function reference(result: string, payload: boolean) {
  const [name, pin] = payload
    ? [
        'payload-archives.json',
        '0702992a0bcbcb380f4dd0e6031f94e78472c8403a338e229e1dcf368067fe29',
      ]
    : [
        'verification.json',
        '781f0ff3a0c4aa8010a440238f9e565612946e0d06a3c454e6600207da04c475',
      ]
  const bytes = await readFile(
    join(root, 'infra/evidence/benchmark-export', name!),
  )
  if (sha(bytes) !== pin) throw new AuthError(503, 'BENCHMARK_BUNDLE_INVALID')
  const raw = JSON.parse(bytes.toString())
  const row = z
    .array(z.object({ resultSha256: fingerprint }))
    .parse(payload ? raw : raw.archives)
    .findIndex((x) => x.resultSha256 === result)
  if (row < 0) throw new AuthError(409, 'BENCHMARK_EXPORT_UNAVAILABLE')
  const ref = entry.parse((payload ? raw : raw.archives)[row])
  if (ref.requiresPayloadScope !== payload || Number(ref.byteLength) > 67108864)
    throw new AuthError(503, 'BENCHMARK_BUNDLE_INVALID')
  return ref
}

async function materialize(operationId: string, ref: z.infer<typeof entry>) {
  // Reuse the CLI's locked journal parts when a worker stops mid-export.
  const uid = process.getuid!()
  const base = join(tmpdir(), 'bb-research-' + uid)
  await mkdir(base, { recursive: true, mode: 0o700 })
  const dir = await lstat(base)
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) !== 0)
    throw Error('Unsafe research work directory')
  const work = join(base, z.uuid().parse(operationId))
  await mkdir(work, { recursive: true, mode: 0o700 })
  try {
    const output = join(work, 'bundle.zip')
    await execute(
      'python3',
      [
        '-B',
        join(root, 'apps/benchmark-runner/analysis/export_core.py'),
        join(root, ref.source),
        output,
        ...(ref.requiresPayloadScope ? ['--include-payload'] : []),
      ],
      {
        timeout: 300000,
        maxBuffer: 16384,
        env: {
          NODE_ENV: 'production',
          PATH: process.env.PATH,
          LANG: 'C.UTF-8',
        },
      },
    )
    if (String((await stat(output)).size) !== ref.byteLength)
      throw Error('Invalid ZIP length')
    const bytes = await readFile(output)
    if (sha(bytes) !== ref.sha256) throw Error('Invalid ZIP digest')
    return bytes
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

export async function bundleViews(
  c: PoolClient,
  runId: string,
  allowPayload: boolean,
) {
  const { rows } = await c.query(
    `SELECT id,includes_payload,created_at,encode(digest,'hex') sha,octet_length(content) size
    FROM control.benchmark_bundles WHERE run_id=$1 AND (NOT includes_payload OR $2) ORDER BY includes_payload`,
    [runId, allowPayload],
  )
  return rows.map((b) =>
    benchmarkArtifact.parse({
      id: b.id,
      kind: 'RESEARCH_BUNDLE',
      mediaType: 'application/zip',
      sha256: b.sha,
      byteLength: String(b.size),
      requiresPayloadScope: b.includes_payload,
      createdAt: b.created_at.toISOString(),
      downloadUrl:
        '/v1/control/benchmark-runs/' +
        runId +
        '/artifacts/' +
        b.id +
        '/download',
    }),
  )
}

export async function downloadBundle(
  c: PoolClient,
  pool: Pool,
  args: Buffer[],
  runId: string,
  id: string,
  user: { userId: string; scopes: string[] },
) {
  const { rows } = await c.query(
    `SELECT b.includes_payload, encode(r.result_digest,'hex') result,encode(b.digest,'hex') digest,octet_length(b.content) size
    FROM control.benchmark_bundles b JOIN control.benchmark_runs r ON r.id=b.run_id
    WHERE r.app_id=$1 AND r.stand_digest=$2 AND r.id=$3 AND b.id=$4`,
    [...args, runId, id],
  )
  const b = rows[0]
  if (!b) throw new AuthError(404, 'BENCHMARK_NOT_FOUND')
  if (b.includes_payload && !user.scopes.includes('payload:read'))
    throw new AuthError(403, 'SCOPE_DENIED')
  const ref = await reference(b.result, b.includes_payload)
  if (b.digest !== ref.sha256 || String(b.size) !== ref.byteLength)
    throw new AuthError(503, 'BENCHMARK_BUNDLE_INVALID')
  if (b.includes_payload)
    await c.query(
      'INSERT INTO control.benchmark_payload_downloads(actor_id,artifact_id) VALUES($1,$2)',
      [user.userId, id],
    )
  return {
    body: Readable.from(bundleChunks(pool, id, ref.sha256, b.size), {
      objectMode: false,
    }),
    size: b.size as number,
    sha: ref.sha256,
    id,
    extension: 'zip',
    mediaType: 'application/zip',
  }
}

// The immutable row's CHECK binds content to the release digest before any
// bytes become visible. TOAST slices keep slow downloads bounded in memory.
async function* bundleChunks(
  pool: Pool,
  id: string,
  digest: string,
  size: number,
) {
  const chunk = 256 * 1024
  for (let pos = 0; pos < size; pos += chunk) {
    const expected = Math.min(chunk, size - pos)
    const { rows } = await pool.query(
      "SELECT substring(content FROM $3::integer FOR $4::integer) part FROM control.benchmark_bundles WHERE id=$1 AND digest=decode($2,'hex')",
      [id, digest, pos + 1, expected],
    )
    const part = rows[0]?.part
    if (!Buffer.isBuffer(part) || part.length !== expected)
      throw Error('BENCHMARK_BUNDLE_INVALID')
    yield part
  }
}

async function processNext(c: PoolClient, args: Buffer[]) {
  const { rows } = await c.query(
    `SELECT e.id,e.run_id,e.includes_payload,encode(r.result_digest,'hex') result,b.id artifact
    FROM control.benchmark_exports e JOIN control.benchmark_runs r ON r.id=e.run_id
    LEFT JOIN control.benchmark_bundles b ON b.run_id=e.run_id AND b.includes_payload=e.includes_payload
    WHERE r.app_id=$1 AND r.stand_digest=$2 AND e.status IN ('PENDING','RUNNING') ORDER BY e.created_at,e.id LIMIT 1`,
    args,
  )
  const job = rows[0]
  if (!job) return false
  await c.query(
    "UPDATE control.benchmark_exports SET status='RUNNING',started_at=coalesce(started_at,now()) WHERE id=$1",
    [job.id],
  )
  let bytes: Buffer | undefined
  let digest: Buffer | undefined
  if (!job.artifact) {
    try {
      const ref = await reference(job.result, job.includes_payload)
      bytes = await materialize(job.id, ref)
      digest = Buffer.from(ref.sha256, 'hex')
    } catch {
      await c.query(
        "UPDATE control.benchmark_exports SET status='FAILED',finished_at=now() WHERE id=$1",
        [job.id],
      )
      return true
    }
  }
  await c.query('BEGIN')
  try {
    const id =
      job.artifact ??
      (
        await c.query(
          'INSERT INTO control.benchmark_bundles(run_id,includes_payload,content,digest) VALUES($1,$2,$3,$4) RETURNING id',
          [job.run_id, job.includes_payload, bytes, digest],
        )
      ).rows[0].id
    await c.query(
      "UPDATE control.benchmark_exports SET status='SUCCEEDED',finished_at=now(),artifact_id=$2 WHERE id=$1",
      [job.id, id],
    )
    await c.query('COMMIT')
  } catch (error) {
    await c.query('ROLLBACK')
    throw error
  }
  return true
}

// A worker which loses its connection loses its stand lock. A replacement can
// rebuild the same RUNNING operation from immutable inputs after restart.
export function exportWorker(api: FastifyInstance, pool: Pool, args: Buffer[]) {
  let active: Promise<void> | undefined,
    closing = false,
    timer: ReturnType<typeof setInterval>
  const lock =
    'benchmark-export/' + args.map((b) => b.toString('hex')).join('/')
  async function drain() {
    const c = await pool.connect()
    let broken = false
    const lost = () => {
      broken = true
    }
    c.on('error', lost)
    try {
      const { rows } = await c.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1,0)) acquired',
        [lock],
      )
      if (rows[0].acquired) {
        try {
          while (!closing && !broken && (await processNext(c, args))) {
            /* drain backlog */
          }
        } finally {
          if (!broken)
            await c.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [
              lock,
            ])
        }
      }
    } catch (error) {
      broken = true
      throw error
    } finally {
      c.removeListener('error', lost)
      c.release(broken)
    }
  }
  function wake() {
    if (!active && !closing)
      active = drain()
        .catch(() => api.log.warn('Benchmark export queue unavailable'))
        .finally(() => {
          active = undefined
        })
  }
  api.addHook('onReady', async () => {
    timer = setInterval(wake, 2000)
    timer.unref()
    wake()
  })
  api.addHook('onClose', async () => {
    closing = true
    clearInterval(timer)
    await active
  })
  return wake
}
