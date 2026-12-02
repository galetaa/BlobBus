import type { PoolClient } from 'pg'
import { address, bytes32, type Address, type Bytes32 } from '@blobbus/protocol'
import { dbBytes, dbHex } from '@blobbus/db/transaction'
import type { FairState, WeightedPlan } from '@blobbus/scheduler'

export async function loadFairCursor(c: PoolClient, ctx: string) {
  const {
    rows: [r],
  } = await c.query(
    'SELECT revision,round_no,producer_cursor,lane_cursor,discovery_producer_cursor FROM publisher.scheduler_state WHERE context_id=$1',
    [ctx],
  )
  if (!r) throw new Error('SCHEDULER_STATE_MISSING')
  return {
    revision: String(r.revision),
    round: BigInt(r.round_no),
    cursor: r.producer_cursor ? address(dbHex(r.producer_cursor)) : null,
    laneCursor: r.lane_cursor ? bytes32(dbHex(r.lane_cursor)) : null,
    discoveryCursor: r.discovery_producer_cursor
      ? address(dbHex(r.discovery_producer_cursor))
      : null,
  }
}
export async function loadFairAccounts(
  c: PoolClient,
  ctx: string,
  producers: readonly Address[],
  weights: Readonly<Record<string, number>>,
) {
  const { rows } = await c.query(
    'SELECT producer,deficit_bytes,last_round,last_lane FROM publisher.producer_scheduler_state WHERE context_id=$1 AND producer=ANY($2::bytea[])',
    [ctx, producers.map(dbBytes)],
  )
  const stored = new Map(rows.map((r) => [dbHex(r.producer), r]))
  return producers.map((producer) => {
    const r = stored.get(producer)
    return {
      producer,
      weight: weights[producer] ?? 1,
      deficit: Number(r?.deficit_bytes ?? 0),
      lastCreditedRound: BigInt(r?.last_round ?? -1),
      lastLane: r?.last_lane ? bytes32(dbHex(r.last_lane)) : null,
    }
  })
}
export interface FairSelection {
  revision: string
  nextLane: Bytes32 | null
  nextProducer?: Address | null
  base: FairState
  result: WeightedPlan
}
export async function applyFairProgress(
  c: PoolClient,
  ctx: string,
  selection: FairSelection,
) {
  const { result, revision, nextLane, nextProducer } = selection
  const updated = await c.query(
    `UPDATE publisher.scheduler_state SET revision=revision+1,round_no=$3,producer_cursor=$4,lane_cursor=$5,discovery_producer_cursor=$6
    WHERE context_id=$1 AND revision=$2`,
    [
      ctx,
      revision,
      String(result.state.round),
      result.state.cursor ? dbBytes(result.state.cursor) : null,
      nextLane ? dbBytes(nextLane) : null,
      // A committed service/credit step must continue its DRR turn. Advancing
      // to the end of a discovered page instead biases groups with different
      // aggregate weights and can repeatedly restart the first heavy producer.
      result.state.cursor ? dbBytes(result.state.cursor)
        : nextProducer ? dbBytes(nextProducer) : null,
    ],
  )
  if (!updated.rowCount) throw new Error('STALE_SCHEDULER_STATE')
  const accounts = result.state.accounts
  await c.query(
    `INSERT INTO publisher.producer_scheduler_state(context_id,producer,deficit_bytes,last_round,last_lane)
    SELECT $1,producer,deficit,last_round,last_lane FROM unnest($2::bytea[],$3::integer[],$4::bigint[],$5::bytea[]) a(producer,deficit,last_round,last_lane)
    ON CONFLICT(context_id,producer) DO UPDATE SET deficit_bytes=excluded.deficit_bytes,last_round=excluded.last_round,last_lane=excluded.last_lane`,
    [
      ctx,
      accounts.map((a) => dbBytes(a.producer)),
      accounts.map((a) => a.deficit),
      accounts.map((a) => String(a.lastCreditedRound)),
      accounts.map((a) => (a.lastLane ? dbBytes(a.lastLane) : null)),
    ],
  )
}
export async function refundFairService(
  c: PoolClient,
  ctx: string,
  batch: string,
) {
  const changed = await c.query(
    `WITH refunds AS (
    SELECT l.producer,sum(r.service_debit_bytes)::int amount FROM publisher.batch_reservations r
    JOIN publisher.queue_items q USING(context_id,event_id) JOIN publisher.lanes l ON l.id=q.lane_pk
    WHERE r.context_id=$1 AND r.batch_id=$2 AND r.status='ACTIVE' AND r.service_debit_bytes>0 GROUP BY l.producer
  ) UPDATE publisher.producer_scheduler_state s SET deficit_bytes=least(253944,s.deficit_bytes+f.amount)
    FROM refunds f WHERE s.context_id=$1 AND s.producer=f.producer`,
    [ctx, batch],
  )
  if (changed.rowCount)
    await c.query(
      'UPDATE publisher.scheduler_state SET revision=revision+1 WHERE context_id=$1',
      [ctx],
    )
}
