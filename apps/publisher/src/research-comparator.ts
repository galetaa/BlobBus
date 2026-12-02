import { readBounded } from '@blobbus/config/files'
import { parseExactJson, sha256Hex, type ApplicationManifest } from '@blobbus/config'
import { address, bytes32, MAX_BATCH_BYTES, MAX_RECORDS, type Bytes32 } from '@blobbus/protocol'
import { checkSuccessor, minimumMarginal, type QueueHead } from '@blobbus/scheduler'
import { dbHex, inTransaction } from '@blobbus/db/transaction'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { initialScore, scorePrefixes, type ScoreState } from '../../benchmark-runner/dist/amfs.js'
import { packBaseline, requiredTransport, type Candidate } from '../../benchmark-runner/dist/baselines.js'
import { networkRuntimeFingerprint } from '../../benchmark-runner/dist/network-runtime.js'
import { discoverWeightedPlan } from './queue-plan.js'
import { guardedAccount, type SenderLease } from './sender-account.js'
import type { DispatchStore } from './dispatch-store.js'

export const researchPresets = [
  'calldata_immediate_v1', 'calldata_batched_v1', 'blob_full_timeout_v1', 'bam_like_v1',
  'auto_current_v1', 'edf_drr_auto_v1', 'amfs_adapt_v1', 'blobbus_v1',
] as const
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const hash = z.string().regex(/^0x[a-f0-9]{64}$/)
export const researchComparatorProfile = z.strictObject({
  version: z.literal('bb1-network-comparator-v1'),
  scope: z.literal('LOCAL_DISPOSABLE_RESEARCH'),
  source: z.literal('LOCAL_EL_CL'),
  isolated: z.literal(true), disposable: z.literal(true), allowSpend: z.literal(true),
  runId: z.uuid(), preset: z.enum(researchPresets),
  chainId: z.string().regex(/^[1-9][0-9]*$/).refine(v => v !== '1'),
  genesisHash: hash, manifestDigest: digest, policyDigest: digest, runtimeSha256: digest,
  payer: z.string().regex(/^0x[a-f0-9]{40}$/),
  timeoutMs: z.union([z.literal(15000), z.literal(60000), z.literal(300000)]).default(60000),
  fillBasisPoints: z.union([z.literal(7500), z.literal(9000), z.literal(10000)]).default(7500),
  b6PrefixBytes: z.literal(32768).default(32768),
}).superRefine((p, c) => {
  if ((['calldata_immediate_v1', 'blobbus_v1'].includes(p.preset) && p.timeoutMs !== 60000) ||
      (p.preset !== 'bam_like_v1' && p.fillBasisPoints !== 7500))
    c.addIssue({ code: 'custom', message: 'Only the frozen applicable tuning axes are configurable' })
})
export type ResearchComparatorProfile = z.infer<typeof researchComparatorProfile>
export interface ResearchDecision {
  version: 'bb1-network-comparator-v1'
  profileSha256: string
  runId: string
  preset: ResearchComparatorProfile['preset']
  runtimeSha256: string
  nowMs: number
  reason: string
  eventIds: readonly Bytes32[]
  encodedBytes: number
}
type Fair = Awaited<ReturnType<typeof discoverWeightedPlan>>
export interface ResearchSelection {
  ids: readonly Bytes32[]
  fair?: Fair
  wait: boolean
  requiredTransport?: 'BLOB' | 'CALLDATA'
  evidence: ResearchDecision
}
const json = (value: unknown) => JSON.stringify(value, (_k, v) => typeof v === 'bigint' ? String(v) : v)

function localEndpoint(path: string) {
  const url = new URL(readBounded(path, 8192).toString('utf8').trim())
  if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    throw Error('RESEARCH_REQUIRES_LOOPBACK_EL_CL')
}

// A code-level hook, enabled only by an operator-owned pinned file. Public policy
// editing remains unchanged. A bound context cannot silently fall back to a
// normal worker: DispatchStore.prepare checks the durable profile binding.
export function loadResearchComparator(
  env: (name: string) => string,
  manifest: ApplicationManifest,
  network: { payer: string; genesisHash: string },
  optional: (name: string) => string | undefined = name => process.env[name],
) {
  const file = optional('BB_RESEARCH_COMPARATOR_FILE')
  if (!file) {
    if (optional('BB_RESEARCH_COMPARATOR_SHA256') || optional('BB_RESEARCH_COMPARATOR_ENABLE'))
      throw Error('RESEARCH_PROFILE_INCOMPLETE')
    return undefined
  }
  if (optional('BB_RESEARCH_COMPARATOR_ENABLE') !== 'local-disposable-only') throw Error('RESEARCH_PROFILE_DISABLED')
  const raw = readBounded(file, 16384), pin = optional('BB_RESEARCH_COMPARATOR_SHA256') ?? ''
  if (!/^[a-f0-9]{64}$/.test(pin) || sha256Hex(raw) !== pin) throw Error('RESEARCH_PROFILE_CHECKSUM_MISMATCH')
  const profile = researchComparatorProfile.parse(parseExactJson(raw, 16384))
  if (profile.chainId !== String(manifest.domain.chainId) || profile.genesisHash !== network.genesisHash ||
      profile.manifestDigest !== manifest.digest || profile.payer !== network.payer ||
      profile.runtimeSha256 !== networkRuntimeFingerprint().runtimeSha256) throw Error('RESEARCH_PROFILE_CONTEXT_MISMATCH')
  localEndpoint(env('BB_EL_URL_FILE')); localEndpoint(env('BB_CL_URL_FILE'))
  return new ResearchComparator(profile, pin)
}

async function binding(c: Pool | PoolClient, context: string) {
  return (await c.query(`SELECT decision->'researchComparison' AS binding FROM publisher.scheduler_waits
    WHERE context_id=$1 AND decision ? 'researchComparison' ORDER BY id LIMIT 1`, [context])).rows[0]?.binding
}

export async function assertResearchWorker(store: DispatchStore, lease: SenderLease, research?: ResearchComparator) {
  if (research) await research.bind(store, lease)
  else if (await binding(store.db, store.contextId)) throw Error('RESEARCH_CONTEXT_REQUIRES_BOUND_WORKER')
}

export async function assertResearchPreparation(c: PoolClient, context: string, research?: ResearchDecision) {
  const bound = await binding(c, context)
  if (!!bound !== !!research || (bound && (bound.profileSha256 !== research!.profileSha256 || bound.preset !== research!.preset || bound.runId !== research!.runId)))
    throw Error('RESEARCH_PREPARATION_PROFILE_MISMATCH')
}

export class ResearchComparator {
  readonly transport: ReturnType<typeof requiredTransport>
  constructor(readonly profile: ResearchComparatorProfile, readonly sha256: string) {
    this.transport = requiredTransport(profile.preset)
  }
  evidence(nowMs: number, ids: readonly Bytes32[], encodedBytes: number, reason: string): ResearchDecision {
    return { version: 'bb1-network-comparator-v1', profileSha256: this.sha256, runId: this.profile.runId,
      preset: this.profile.preset, runtimeSha256: this.profile.runtimeSha256, nowMs, reason, eventIds: ids, encodedBytes }
  }
  async bind(store: DispatchStore, lease: SenderLease) {
    if (store.policyDigest !== this.profile.policyDigest) throw Error('RESEARCH_POLICY_CHANGED')
    await inTransaction(store.db, async c => {
      await c.query('SELECT context_id FROM publisher.admission_counters WHERE context_id=$1 FOR UPDATE', [store.contextId])
      await guardedAccount(c, lease)
      const bound = await binding(c, store.contextId)
      if (bound) {
        if (bound.profileSha256 !== this.sha256 || bound.preset !== this.profile.preset || bound.runId !== this.profile.runId)
          throw Error('RESEARCH_CONTEXT_ALREADY_BOUND')
        return
      }
      if ((await c.query('SELECT 1 FROM publisher.nonce_families WHERE context_id=$1 LIMIT 1', [store.contextId])).rowCount)
        throw Error('RESEARCH_REQUIRES_UNUSED_CONTEXT')
      const state = (await c.query('UPDATE publisher.scheduler_state SET revision=revision+1 WHERE context_id=$1 RETURNING revision-1 AS previous', [store.contextId])).rows[0]
      if (!state) throw Error('SCHEDULER_STATE_MISSING')
      await c.query(`INSERT INTO publisher.scheduler_waits(context_id,policy_version,base_revision,wake_at,decision)
        SELECT $1,policy_version,$2,clock_timestamp(),$3 FROM publisher.admission_counters WHERE context_id=$1`,
      [store.contextId, state.previous, json({ researchComparison: this.evidence(Date.now(), [], 0, 'PROFILE_BOUND'),
        profile: this.profile, score: initialScore() })])
    })
  }
  private async prefixes(store: DispatchStore, now: Date) {
    // Materialize metadata only. Every candidate is already admitted, visible at
    // this instant and starts at a parent-eligible lane head. No future offers,
    // fees, payloads or signature material enter the policy selector.
    const { rows } = await store.db.query(`SELECT h.lane_id,h.producer,q.event_id,e.previous_event_id,q.sequence,
      q.admission_size,q.accepted_at,q.state,q.not_before,
      (SELECT min(d.deadline_at) FROM publisher.queue_items d WHERE d.lane_pk=q.lane_pk AND d.sequence>=q.sequence AND d.state='QUEUED') AS effective_deadline
      FROM publisher.lane_queue_heads h
      JOIN LATERAL (SELECT * FROM publisher.queue_items q WHERE q.lane_pk=h.lane_pk AND q.sequence>=h.sequence
        ORDER BY q.sequence LIMIT $3) q ON true
      JOIN publisher.event_contents e ON e.context_id=q.context_id AND e.event_id=q.event_id
      WHERE h.context_id=$1 AND h.not_before<=$2
      ORDER BY h.producer,h.lane_id,q.sequence LIMIT 100001`, [store.contextId, now, MAX_RECORDS])
    if (rows.length > 100000) throw Error('RESEARCH_DISCOVERY_CAP_EXCEEDED')
    const lanes = new Map<string, QueueHead[]>(), stopped = new Set<string>()
    for (const row of rows) {
      const laneId = bytes32(dbHex(row.lane_id)), prefix = lanes.get(laneId) ?? []
      // An ineligible middle record closes this lane's prefix. Filtering it out
      // in SQL would expose a later successor across a delayed/reserved parent.
      if (stopped.has(laneId)) continue
      if (row.state !== 'QUEUED' || row.not_before.getTime() > now.getTime()) {
        stopped.add(laneId)
        continue
      }
      const head: QueueHead = { eventId: bytes32(dbHex(row.event_id)), previousEventId: bytes32(dbHex(row.previous_event_id)),
        laneId, producer: address(dbHex(row.producer)), sequence: BigInt(row.sequence), marginalBytes: row.admission_size,
        acceptedAtMs: row.accepted_at.getTime(), effectiveDeadlineMs: row.effective_deadline.getTime() }
      if (head.acceptedAtMs > now.getTime()) throw Error('RESEARCH_FUTURE_ADMISSION')
      if (prefix.length) checkSuccessor(prefix.at(-1)!, head)
      prefix.push(head); lanes.set(laneId, prefix)
    }
    return [...lanes.values()]
  }
  private async score(store: DispatchStore, lease: SenderLease, prefixes: QueueHead[][], nowMs: number) {
    return inTransaction(store.db, async c => {
      await c.query('SELECT context_id FROM publisher.admission_counters WHERE context_id=$1 FOR UPDATE', [store.contextId])
      await guardedAccount(c, lease)
      const last = (await c.query(`SELECT decision->'score' AS score FROM publisher.scheduler_waits
        WHERE context_id=$1 AND decision->'researchComparison'->>'profileSha256'=$2 AND decision ? 'score'
        ORDER BY id DESC LIMIT 1`, [store.contextId, this.sha256])).rows[0]?.score
      if (!last || !Array.isArray(last.weights) || last.weights.length !== 3) throw Error('RESEARCH_SCORE_STATE_MISSING')
      const previous: ScoreState = { round: last.round, weights: [BigInt(last.weights[0]), BigInt(last.weights[1]), BigInt(last.weights[2])] }
      const scored = scorePrefixes(prefixes, { nowMs, timeoutMs: this.profile.timeoutMs }, previous, this.profile.b6PrefixBytes)
      if (json(scored.state) !== json(previous)) {
        const state = (await c.query('UPDATE publisher.scheduler_state SET revision=revision+1 WHERE context_id=$1 RETURNING revision-1 AS previous', [store.contextId])).rows[0]
        await c.query(`INSERT INTO publisher.scheduler_waits(context_id,policy_version,base_revision,wake_at,decision)
          SELECT $1,policy_version,$2,$3,$4 FROM publisher.admission_counters WHERE context_id=$1`,
        [store.contextId, state.previous, new Date(nowMs + 1000), json({ researchComparison: this.evidence(nowMs, scored.candidate.records.map(r => r.eventId), scored.candidate.bytes, scored.candidate.reason), score: scored.state })])
      }
      return scored.candidate
    })
  }
  async select(store: DispatchStore, lease: SenderLease, now: Date, weights: Readonly<Record<string, number>>): Promise<ResearchSelection> {
    const preset = this.profile.preset, nowMs = now.getTime()
    if (preset === 'blobbus_v1') throw Error('BLOB_BUS_USES_PRODUCTION_DECISION')
    let fair: Fair | undefined, candidate: Candidate
    if (preset === 'edf_drr_auto_v1') {
      fair = await discoverWeightedPlan(store.db, store.contextId, now, weights)
      const visible = new Map([...fair.initial, ...fair.successors, ...fair.discovered.map(v => v.head)].map(h => [h.eventId, h]))
      const records = fair.result.service.map(v => visible.get(v.eventId)!)
      const full = fair.result.capacityDeferred > 0 || records.length === MAX_RECORDS || fair.result.encodedBytes + minimumMarginal > MAX_BATCH_BYTES
      const oldest = Math.min(...fair.initial.map(h => h.acceptedAtMs))
      const reason = !records.length ? 'EMPTY' : full ? 'CAPACITY'
        : fair.globalMinimumDeadlineMs !== null && fair.globalMinimumDeadlineMs <= nowMs + fair.guardMs ? 'DEADLINE_GUARD'
        : nowMs - oldest >= this.profile.timeoutMs ? 'TIMEOUT' : 'WAIT'
      candidate = { records, bytes: fair.result.encodedBytes, deferred: fair.result.capacityDeferred, reason }
    } else {
      const prefixes = await this.prefixes(store, now)
      candidate = preset === 'amfs_adapt_v1'
        ? await this.score(store, lease, prefixes, nowMs)
        : packBaseline(preset, prefixes, { nowMs, timeoutMs: this.profile.timeoutMs, fillBasisPoints: this.profile.fillBasisPoints })
    }
    const ids = candidate.records.map(r => r.eventId)
    return { ids, ...(fair ? { fair } : {}), wait: candidate.reason === 'WAIT',
      ...(this.transport ? { requiredTransport: this.transport } : {}),
      evidence: this.evidence(nowMs, ids, candidate.bytes, candidate.reason) }
  }
}
