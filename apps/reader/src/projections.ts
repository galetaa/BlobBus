import type { Pool } from 'pg'
import { inTransaction, dbHex } from '@blobbus/db/transaction'

// Recompute an affected lane from immutable occurrences. This handles late predecessors,
// newly discovered equivocation, multiple occurrences and pre-final forks with the same code.
export async function projectNext(db: Pool, ctx: string) {
  return inTransaction(db, async (c) => {
    const {
      rows: [selected],
    } = await c.query(
      `SELECT w.lane_pk FROM reader.projection_work w JOIN reader.lanes l ON l.id=w.lane_pk
      JOIN reader.scan_cursors s ON s.context_id=l.context_id WHERE l.context_id=$1 AND s.halted_reason IS NULL
      ORDER BY w.changed_at,w.lane_pk LIMIT 1 FOR UPDATE OF w SKIP LOCKED`,
      [ctx],
    )
    if (!selected) return null
    const lane = selected.lane_pk
    const {
      rows: [p],
    } = await c.query(
      `WITH dispute AS (
      SELECT min(sequence) AS pos FROM reader.conflict_evidence WHERE lane_pk=$1
    ), eligible AS (
      SELECT e.sequence,e.event_id,e.previous_event_id,bool_or(b.finalized) AS finalized
      FROM reader.event_contents e JOIN reader.event_validation v USING(context_id,event_id)
      JOIN reader.event_occurrences o USING(context_id,event_id)
      JOIN reader.publications pub ON pub.id=o.publication_id JOIN reader.publication_contents pc ON pc.publication_id=pub.id
      JOIN reader.chain_blocks b ON b.chain_id=pub.chain_id AND b.block_hash=pub.block_hash CROSS JOIN dispute
      WHERE e.lane_pk=$1 AND v.verification='VALID' AND v.authorization_result='AUTHORIZED' AND o.record_result='VALID' AND o.authentic_authorized
        AND b.canonical AND pc.availability='AVAILABLE' AND pc.structure_status IN ('VALID','PARTIALLY_VALID')
        AND (dispute.pos IS NULL OR e.sequence<dispute.pos)
      GROUP BY e.sequence,e.event_id,e.previous_event_id
    ), ordered AS (
      SELECT a.*,mode, row_number() OVER w AS expected_sequence,
        lag(event_id,1,decode(repeat('00',32),'hex')) OVER w AS expected_previous
      FROM eligible a CROSS JOIN (VALUES(false),(true)) m(mode) WHERE NOT mode OR finalized
      WINDOW w AS (PARTITION BY mode ORDER BY sequence,event_id)
    ), checked AS (
      SELECT *,bool_and(sequence=expected_sequence AND previous_event_id=expected_previous)
        OVER (PARTITION BY mode ORDER BY sequence,event_id ROWS UNBOUNDED PRECEDING) AS contiguous FROM ordered
    ), observed AS (SELECT sequence,event_id FROM checked WHERE NOT mode AND contiguous ORDER BY sequence DESC LIMIT 1),
    final AS (SELECT sequence,event_id FROM checked WHERE mode AND contiguous ORDER BY sequence DESC LIMIT 1)
    SELECT coalesce(o.sequence,0) obs,coalesce(o.event_id,decode(repeat('00',32),'hex')) obs_tip,
      coalesce(f.sequence,0) fin,coalesce(f.event_id,decode(repeat('00',32),'hex')) fin_tip,
      CASE WHEN EXISTS (SELECT 1 FROM eligible WHERE sequence>coalesce(o.sequence,0)) THEN coalesce(o.sequence,0)+1 END gap, dispute.pos conflict
      FROM dispute LEFT JOIN observed o ON true LEFT JOIN final f ON true`,
      [lane],
    )
    await c.query(
      `INSERT INTO reader.lane_projections(lane_pk,observed_sequence,observed_tip,finalized_sequence,finalized_tip,first_gap,conflict_at)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(lane_pk) DO UPDATE SET observed_sequence=excluded.observed_sequence,observed_tip=excluded.observed_tip,
      finalized_sequence=excluded.finalized_sequence,finalized_tip=excluded.finalized_tip,first_gap=excluded.first_gap,conflict_at=excluded.conflict_at,
      revision=lane_projections.revision+1 WHERE (lane_projections.observed_sequence,lane_projections.observed_tip,lane_projections.finalized_sequence,
        lane_projections.finalized_tip,lane_projections.first_gap,lane_projections.conflict_at) IS DISTINCT FROM
        (excluded.observed_sequence,excluded.observed_tip,excluded.finalized_sequence,excluded.finalized_tip,excluded.first_gap,excluded.conflict_at)`,
      [lane, p.obs, p.obs_tip, p.fin, p.fin_tip, p.gap, p.conflict],
    )
    await c.query('DELETE FROM reader.projection_work WHERE lane_pk=$1', [lane])
    return {
      lanePk: String(lane),
      observedSequence: String(p.obs),
      finalizedSequence: String(p.fin),
      finalizedTip: dbHex(p.fin_tip),
    }
  })
}
