import type { PoolClient } from 'pg'
import { address, bytes32, type Address, type Bytes32 } from '@blobbus/protocol'
import { dbBytes, dbHex } from '@blobbus/db/transaction'
import type { ProducerCredit } from '@blobbus/scheduler'

// All persisted addresses/lane IDs have fixed widths of 20/32 bytes. These
// open bytea bounds sort outside both domains, including their all-zero and
// all-ones keys. They keep optional cursors as B-tree seek conditions.
const beforeKeys = Buffer.alloc(0)
const afterKeys = Buffer.alloc(33, 0xff)

export interface DiscoveryRow {
  producer: Buffer
  lane_id: Buffer
  lane_pk: string
  event_id: Buffer
  previous_event_id: Buffer
  sequence: string
  effective_deadline: Date
  accepted_at: Date
  admission_size: number
}
export const headColumns = `lane_pk,lane_id,producer,event_id,previous_event_id,sequence,admission_size,accepted_at,effective_deadline`

// DISTINCT over lane heads would scan every stream of a busy producer. Each
// recursive step instead seeks strictly past that producer in the index.
export async function normalProducerPage(
  c: PoolClient,
  ctx: string,
  now: Date,
  guard: Date,
  marker: Address | null,
) {
  async function read(after: Address | null, through: Address | null, limit: number) {
    const { rows } = await c.query<{ producer: Buffer }>({
      name: 'bb_normal_producers_v3',
      text: `WITH RECURSIVE page AS (
        (SELECT producer,1 AS ordinal FROM publisher.lane_queue_heads
         WHERE (context_id,producer) >= ($1::uuid,$4::bytea)
           AND (context_id,producer) < ($1,$5::bytea) AND not_before<=$2 AND effective_deadline>$3
         ORDER BY context_id,producer,lane_id LIMIT 1)
        UNION ALL
        SELECT h.producer,p.ordinal+1 FROM page p CROSS JOIN LATERAL (
          SELECT producer FROM publisher.lane_queue_heads
          WHERE (context_id,producer) > ($1,p.producer)
            AND (context_id,producer) < ($1,$5::bytea) AND not_before<=$2 AND effective_deadline>$3
          ORDER BY context_id,producer,lane_id LIMIT 1
        ) h WHERE p.ordinal<$6
      ) SELECT producer FROM page ORDER BY ordinal`,
      values: [ctx, now, guard, after ? dbBytes(after) : beforeKeys,
        through ? dbBytes(through) : afterKeys, limit],
    })
    return rows.map((r) => address(dbHex(r.producer)))
  }
  // The extra producer is a bounded continuation probe, not a head candidate.
  // Cursors name the next producer to include, so a partially consumed quantum
  // can continue instead of restarting service at a different page boundary.
  const page = await read(marker, null, 129)
  if (marker && page.length < 129)
    page.push(...await read(null, marker, 129 - page.length))
  return { producers: page.slice(0, 128), nextProducer: page[128] ?? page[0] ?? null,
    continuation: page[128] }
}

interface LanePage {
  first: Bytes32
  after: Bytes32 | null
  wrapped: boolean
  finished: boolean
  buffered: DiscoveryRow[]
}
interface Range {
  producer: Address
  after: Bytes32 | null
  before: Bytes32 | null
}

// This adapter owns only discovery cursors, never DRR credits. At most one new
// normal lane is exposed per selected record. Buffered metadata counts toward
// the candidate bound even when selection ends before consuming it.
export async function normalLaneDiscovery(
  c: PoolClient,
  ctx: string,
  now: Date,
  guard: Date,
  producers: readonly Address[],
  accounts: readonly ProducerCredit[],
  laneMarker: Bytes32 | null,
  urgentCount: number,
) {
  const pages = new Map<Address, LanePage>()
  const absent = new Set<Address>()
  const completeProducerPage = producers.length < 128
  const normalProducers = new Set(producers)
  const lastLanes = new Map(accounts.map((a) => [a.producer, a.lastLane]))
  // Reserve room for every possible contiguous successor before prefetching.
  const headBudget = 1024 - 256
  let readHeads = urgentCount
  let limitReached = false
  async function read(ranges: readonly Range[], limit: number) {
    if (!ranges.length || !limit) return []
    const { rows } = await c.query<DiscoveryRow>({
      name: 'bb_normal_lane_page_v2',
      text: `SELECT h.* FROM unnest($4::bytea[],$5::bytea[],$6::bytea[])
        WITH ORDINALITY p(producer,after_lane,before_lane,ordinal)
        CROSS JOIN LATERAL (
          SELECT ${headColumns} FROM publisher.lane_queue_heads
          WHERE (context_id,producer,lane_id) > ($1::uuid,p.producer,p.after_lane)
            AND (context_id,producer,lane_id) < ($1,p.producer,p.before_lane)
            AND not_before<=$2 AND effective_deadline>$3
          ORDER BY context_id,producer,lane_id LIMIT $7
        ) h ORDER BY p.ordinal,h.lane_id`,
      values: [ctx, now, guard, ranges.map((r) => dbBytes(r.producer)),
        ranges.map((r) => r.after ? dbBytes(r.after) : beforeKeys),
        ranges.map((r) => r.before ? dbBytes(r.before) : afterKeys), limit],
    })
    readHeads += rows.length
    if (readHeads > headBudget) throw new Error('QUEUE_CANDIDATE_LIMIT')
    return rows
  }
  function remember(row: DiscoveryRow) {
    const producer = address(dbHex(row.producer)), lane = bytes32(dbHex(row.lane_id))
    pages.set(producer, { first: lane, after: lane, wrapped: false,
      finished: false, buffered: [] })
  }
  async function first(ids: readonly Address[]) {
    const ranges = ids.map((producer) => ({ producer,
      after: lastLanes.get(producer) ?? laneMarker, before: null }))
    const found = await read(ranges, 1)
    const present = new Set(found.map((r) => dbHex(r.producer)))
    const missing = ranges.filter((r) => !present.has(r.producer))
    if (missing.length)
      found.push(...await read(missing.map((r) => ({ ...r, after: null })), 1))
    for (const row of found) remember(row)
    return found
  }
  const initial = await first(producers)
  return {
    initial,
    get readHeads() { return readHeads },
    get limitReached() { return limitReached },
    async take(producer: Address): Promise<DiscoveryRow | undefined> {
      const page = pages.get(producer)
      if (!page) {
        if (absent.has(producer) || (completeProducerPage && !normalProducers.has(producer))) return
        if (readHeads >= headBudget) { limitReached = true; return }
        const head = (await first([producer]))[0]
        if (!head) absent.add(producer)
        return head
      }
      if (page.buffered.length) return page.buffered.shift()
      while (!page.finished && !page.buffered.length) {
        const available = headBudget - readHeads
        if (!available) { limitReached = true; return }
        const limit = Math.min(8, available)
        const rows = await read([{ producer, after: page.after,
          before: page.wrapped ? page.first : null }], limit)
        page.buffered.push(...rows)
        if (rows.length) page.after = bytes32(dbHex(rows.at(-1)!.lane_id))
        if (rows.length < limit) {
          if (page.wrapped) page.finished = true
          else { page.wrapped = true; page.after = null }
        }
      }
      return page.buffered.shift()
    },
  }
}
