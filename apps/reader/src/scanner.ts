import type { Pool, PoolClient } from 'pg'
import { decodeEventLog, numberToHex } from 'viem'
import { z } from 'zod'
import type { ApplicationManifest } from '@blobbus/config'
import { uint64 } from '@blobbus/protocol'
import {
  publicationEvents,
  batchTopics,
  checkpointTopic,
  finalizedBlock,
  type CallRpc,
} from '@blobbus/chain'
import { dbHex, dbBytes, inTransaction } from '@blobbus/db/transaction'
import { header, logSchema, quantity, receiptSchema } from './wire.js'

export async function provisionReader(
  db: Pool,
  manifest: ApplicationManifest,
  startBlock: string,
) {
  uint64(startBlock)
  return inTransaction(db, async (c) => {
    await c.query('SET LOCAL ROLE bb_migrator')
    const args = [
      String(manifest.domain.chainId),
      dbBytes(manifest.domain.verifyingContract),
      dbBytes(manifest.appId),
      startBlock,
    ]
    await c.query(
      'INSERT INTO reader.contexts(chain_id,registry,app_id,deployment_start_block,protocol_version) VALUES($1,$2,$3,$4,1) ON CONFLICT DO NOTHING',
      args,
    )
    const {
      rows: [x],
    } = await c.query(
      'SELECT id FROM reader.contexts WHERE chain_id=$1 AND registry=$2 AND app_id=$3 AND deployment_start_block=$4 FOR UPDATE',
      args,
    )
    if (!x) throw new Error('CONTEXT_MISMATCH')
    await c.query(
      'INSERT INTO reader.scan_cursors(context_id,chain_id,manifest_digest) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
      [x.id, args[0], Buffer.from(manifest.digest, 'hex')],
    )
    if (
      !(
        await c.query(
          'SELECT 1 FROM reader.scan_cursors WHERE context_id=$1 AND manifest_digest=$2',
          [x.id, Buffer.from(manifest.digest, 'hex')],
        )
      ).rowCount
    )
      throw new Error('MANIFEST_MISMATCH')
    return String(x.id)
  })
}

type RegistryLog = z.output<typeof logSchema>
function sameLog(a: RegistryLog, b: RegistryLog) {
  return (
    !a.removed &&
    !b.removed &&
    a.address === b.address &&
    a.blockHash === b.blockHash &&
    a.blockNumber === b.blockNumber &&
    a.transactionHash === b.transactionHash &&
    a.transactionIndex === b.transactionIndex &&
    a.logIndex === b.logIndex &&
    a.data === b.data &&
    a.topics.length === b.topics.length &&
    a.topics.every((v, i) => v === b.topics[i])
  )
}
async function publication(
  log: RegistryLog,
  manifest: ApplicationManifest,
  rpc: CallRpc,
) {
  const raw = receiptSchema.parse(
    await rpc('eth_getTransactionReceipt', [log.transactionHash]),
  )
  if (
    raw.status !== '0x1' ||
    raw.transactionHash !== log.transactionHash ||
    raw.transactionIndex !== log.transactionIndex ||
    raw.blockHash !== log.blockHash ||
    raw.blockNumber !== log.blockNumber ||
    log.address !== manifest.domain.verifyingContract ||
    !raw.logs.some((v) => {
      // Unrelated EVM logs can contain larger data than a Registry event.
      if (
        !v ||
        typeof v !== 'object' ||
        !('address' in v) ||
        String(v.address).toLowerCase() !== log.address
      )
        return false
      const candidate = logSchema.safeParse(v)
      return candidate.success && sameLog(candidate.data, log)
    })
  )
    throw new Error('RECEIPT_LOG_MISMATCH')
  const [first, ...rest] = log.topics
  const decoded = decodeEventLog({
    abi: publicationEvents,
    topics: [first!, ...rest],
    data: log.data,
    strict: true,
  })
  if (decoded.args.appId !== manifest.appId) throw new Error('APP_MISMATCH')
  const direct = raw.to === manifest.domain.verifyingContract
  const actor = (
    'publisher' in decoded.args ? decoded.args.publisher : decoded.args.relayer
  ).toLowerCase()
  if (direct && actor !== raw.from) throw new Error('PUBLISHER_MISMATCH')
  const transport =
    decoded.eventName === 'BlobBatchPublished'
      ? 'BLOB'
      : decoded.eventName === 'CalldataBatchPublished'
        ? 'CALLDATA'
        : 'CHECKPOINT'
  return {
    log,
    direct,
    actor,
    transport,
    args: JSON.stringify(decoded.args, (_k, v) =>
      typeof v === 'bigint' ? String(v) : v,
    ),
  }
}
async function persistPublication(
  c: PoolClient,
  ctx: string,
  chain: string,
  p: Awaited<ReturnType<typeof publication>>,
) {
  const l = p.log,
    args = [
      ctx,
      chain,
      dbBytes(l.blockHash),
      dbBytes(l.transactionHash),
      String(l.transactionIndex),
      String(l.logIndex),
      p.transport,
      dbBytes(p.actor),
      l.topics.map(dbBytes),
      dbBytes(l.data),
      p.args,
      p.direct,
    ]
  await c.query(
    `INSERT INTO reader.publications(context_id,chain_id,block_hash,tx_hash,transaction_index,log_index,transport,publisher,topics,log_data,advertised,receipt_status,direct_call)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,true,$12) ON CONFLICT DO NOTHING`,
    args,
  )
  const {
    rows: [pub],
  } = await c.query(
    'SELECT id FROM reader.publications WHERE context_id=$1 AND block_hash=$2 AND tx_hash=$3 AND log_index=$4',
    [ctx, dbBytes(l.blockHash), dbBytes(l.transactionHash), String(l.logIndex)],
  )
  await c.query(
    'INSERT INTO reader.retrieval_jobs(publication_id,state,last_reason) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
    [
      pub.id,
      p.direct ? 'PENDING' : 'UNSUPPORTED',
      p.direct ? null : 'UNSUPPORTED_INTERNAL_CALL',
    ],
  )
  await c.query(
    "INSERT INTO reader.publication_contents(publication_id,availability) VALUES($1,'UNKNOWN') ON CONFLICT DO NOTHING",
    [pub.id],
  )
}
export class HeaderScanner {
  readonly chain: string
  constructor(
    readonly db: Pool,
    readonly ctx: string,
    readonly manifest: ApplicationManifest,
    readonly rpc: CallRpc,
    readonly source: string,
  ) {
    if (!/^[a-zA-Z0-9_.-]{1,96}$/.test(source))
      throw new Error('INVALID_SOURCE_ID')
    this.chain = String(manifest.domain.chainId)
  }
  private async logs(from: bigint, end: bigint, topics: unknown[]) {
    const filter = {
      address: this.manifest.domain.verifyingContract,
      fromBlock: numberToHex(from),
      toBlock: numberToHex(end),
      topics,
    }
    return z
      .array(logSchema)
      .max(8192)
      .parse(await this.rpc('eth_getLogs', [filter]))
  }
  async recoverCheckpointRange() {
    const {
      rows: [job],
    } = await this.db.query(
      `SELECT j.*,s.finalized_number,s.revision FROM reader.checkpoint_rescans j
      JOIN reader.scan_cursors s USING(context_id) WHERE j.context_id=$1 AND s.halted_reason IS NULL`,
      [this.ctx],
    )
    if (!job || job.finalized_number === null) return null
    const from = BigInt(job.next_block),
      target = BigInt(job.target_block),
      final = BigInt(job.finalized_number)
    if (from > final) return null
    let end = from + 31n
    if (target < end) end = target
    if (final < end) end = final
    let logs: RegistryLog[]
    for (;;) {
      try {
        logs = await this.logs(from, end, [
          checkpointTopic,
          null,
          this.manifest.appId,
        ])
        break
      } catch (error) {
        if (from === end) throw error
        end = from + (end - from) / 2n
      }
    }
    const endpoint = await this.block(end)
    if (!endpoint) throw new Error('ANCHOR_UNAVAILABLE')
    const saved = await this.db.query(
      'SELECT 1 FROM reader.chain_blocks WHERE chain_id=$1 AND number=$2 AND block_hash=$3 AND canonical AND finalized',
      [this.chain, String(end), dbBytes(endpoint.hash)],
    )
    if (!saved.rowCount) throw new Error('CHECKPOINT_RESCAN_ANCHOR_MISMATCH')
    const pubs: Awaited<ReturnType<typeof publication>>[] = []
    for (const log of logs) {
      if (
        log.blockNumber < from ||
        log.blockNumber > end ||
        log.topics[0] !== checkpointTopic
      )
        throw new Error('LOG_RANGE_MISMATCH')
      pubs.push(await publication(log, this.manifest, this.rpc))
    }
    return inTransaction(this.db, async (c) => {
      await this.lock(c, job.revision)
      const claim = await c.query(
        'SELECT 1 FROM reader.checkpoint_rescans WHERE context_id=$1 AND next_block=$2 FOR UPDATE',
        [this.ctx, String(from)],
      )
      if (!claim.rowCount) return null
      for (const p of pubs) {
        const block = await c.query(
          'SELECT 1 FROM reader.chain_blocks WHERE chain_id=$1 AND number=$2 AND block_hash=$3 AND canonical AND finalized',
          [this.chain, String(p.log.blockNumber), dbBytes(p.log.blockHash)],
        )
        if (!block.rowCount)
          throw new Error('CHECKPOINT_RESCAN_ANCHOR_MISMATCH')
        await persistPublication(c, this.ctx, this.chain, p)
      }
      if (end === target)
        await c.query(
          'DELETE FROM reader.checkpoint_rescans WHERE context_id=$1',
          [this.ctx],
        )
      else
        await c.query(
          'UPDATE reader.checkpoint_rescans SET next_block=$2 WHERE context_id=$1',
          [this.ctx, String(end + 1n)],
        )
      return { through: String(end), publications: pubs.length }
    })
  }
  /** Re-read an already indexed finalized window without moving any scan/ACK cursor. */
  async rescanRange(from: bigint, through: bigint, guard: (client: PoolClient) => Promise<void> = async () => {}) {
    if (from < 0n || through < from || through - from >= 256n) throw new Error('INVALID_RANGE')
    const { rows: [state] } = await this.db.query(`SELECT s.*,c.deployment_start_block FROM reader.scan_cursors s
      JOIN reader.contexts c ON c.id=s.context_id WHERE s.context_id=$1`, [this.ctx])
    if (!state || state.manifest_digest.toString('hex') !== this.manifest.digest || state.chain_id !== this.chain)
      throw new Error('CONTEXT_MISMATCH')
    if (state.halted_reason !== null) throw new Error('READER_HALTED')
    if (state.finalized_number === null || from < BigInt(state.deployment_start_block) || through > BigInt(state.finalized_number))
      throw new Error('RECOVERY_RANGE_NOT_FINALIZED')
    if (quantity.parse(await this.rpc('eth_chainId', [])) !== BigInt(this.chain)) throw new Error('DOMAIN_MISMATCH')
    const anchored = await this.block(BigInt(state.finalized_number))
    if (!anchored || anchored.hash !== dbHex(state.finalized_hash)) {
      await this.halt(state.revision)
      throw new Error('FINALIZED_HISTORY_CONFLICT')
    }
    let end = through, logs: RegistryLog[]
    for (;;) {
      try {
        logs = [...await this.logs(from, end, [batchTopics, this.manifest.appId]),
          ...await this.logs(from, end, [checkpointTopic, null, this.manifest.appId])]
        if (logs.length > 8192) throw new Error('LOG_RANGE_LIMIT')
        break
      } catch (error) { if (from === end) throw error; end = from + (end - from) / 2n }
    }
    const headers: z.output<typeof header>[] = []
    for (let number = from; number <= end; number++) {
      const value = await this.block(number)
      if (!value || (headers.length && value.parentHash !== headers.at(-1)!.hash)) throw new Error('HEAD_CHANGED')
      const saved = await this.db.query(`SELECT 1 FROM reader.chain_blocks WHERE chain_id=$1 AND number=$2 AND block_hash=$3
        AND parent_hash=$4 AND canonical AND finalized`, [this.chain, String(value.number), dbBytes(value.hash), dbBytes(value.parentHash)])
      if (!saved.rowCount) { await this.halt(state.revision); throw new Error('FINALIZED_HISTORY_CONFLICT') }
      headers.push(value)
    }
    const publications: Awaited<ReturnType<typeof publication>>[] = []
    for (const log of logs) {
      if (log.blockNumber < from || log.blockNumber > end || log.blockHash !== headers[Number(log.blockNumber-from)]?.hash)
        throw new Error('LOG_RANGE_MISMATCH')
      publications.push(await publication(log, this.manifest, this.rpc))
    }
    if ((await this.block(end))?.hash !== headers.at(-1)!.hash) throw new Error('HEAD_CHANGED')
    return inTransaction(this.db, async client => {
      await this.lock(client, state.revision)
      await guard(client)
      for (const value of headers) {
        const stored = await client.query(`SELECT 1 FROM reader.chain_blocks WHERE chain_id=$1 AND number=$2 AND block_hash=$3
          AND parent_hash=$4 AND canonical AND finalized`, [this.chain, String(value.number), dbBytes(value.hash), dbBytes(value.parentHash)])
        if (!stored.rowCount) throw new Error('FINALIZED_HISTORY_CONFLICT')
      }
      for (const value of publications) await persistPublication(client, this.ctx, this.chain, value)
      return { through: String(end), publications: publications.length }
    })
  }
  async block(number: bigint | 'latest' | 'finalized') {
    const r =
      number === 'finalized'
        ? await finalizedBlock(this.rpc)
        : await this.rpc('eth_getBlockByNumber', [
            typeof number === 'bigint' ? numberToHex(number) : number,
            false,
          ])
    if (r === null) return null
    const b = header.parse(r)
    if (typeof number === 'bigint' && b.number !== number)
      throw new Error('BLOCK_HEIGHT_MISMATCH')
    return b
  }
  private async lock(c: PoolClient, revision: string) {
    await c.query(
      "SELECT pg_advisory_xact_lock(hashtext('reader-chain'),hashtext($1))",
      [this.chain],
    )
    const {
      rows: [r],
    } = await c.query(
      'SELECT revision,halted_reason FROM reader.scan_cursors WHERE context_id=$1 FOR UPDATE',
      [this.ctx],
    )
    if (!r || r.revision !== revision) throw new Error('SCAN_CHANGED')
    if (r.halted_reason) throw new Error(r.halted_reason)
  }
  private async halt(revision: string) {
    await inTransaction(this.db, async (c) => {
      await this.lock(c, revision)
      await c.query(
        "UPDATE reader.scan_cursors SET halted_reason='FINALIZED_HISTORY_CONFLICT',revision=revision+1 WHERE chain_id=$1",
        [this.chain],
      )
    })
    return { state: 'HALT' }
  }
  async scan(maxBlocks = 32) {
    if (!Number.isSafeInteger(maxBlocks) || maxBlocks < 1 || maxBlocks > 256)
      throw new Error('INVALID_RANGE')
    if (
      quantity.parse(await this.rpc('eth_chainId', [])) !== BigInt(this.chain)
    )
      throw new Error('DOMAIN_MISMATCH')
    const {
      rows: [s],
    } = await this.db.query(
      'SELECT s.*,c.deployment_start_block,c.app_id,c.registry FROM reader.scan_cursors s JOIN reader.contexts c ON c.id=s.context_id WHERE s.context_id=$1',
      [this.ctx],
    )
    if (
      !s ||
      s.manifest_digest.toString('hex') !== this.manifest.digest ||
      s.chain_id !== this.chain ||
      dbHex(s.app_id) !== this.manifest.appId ||
      dbHex(s.registry) !== this.manifest.domain.verifyingContract
    )
      throw new Error('CONTEXT_MISMATCH')
    if (s.halted_reason) return { state: 'HALT' }
    const last = s.last_number === null ? null : BigInt(s.last_number),
      start = BigInt(s.deployment_start_block)
    const latest = await this.block('latest')
    if (!latest) throw new Error('HEAD_UNAVAILABLE')
    if (s.finalized_number !== null) {
      const anchored = await this.block(BigInt(s.finalized_number))
      if (!anchored) throw new Error('ANCHOR_UNAVAILABLE')
      if (anchored.hash !== dbHex(s.finalized_hash))
        return this.halt(s.revision)
    }
    if (last !== null) {
      const current = await this.block(last)
      if (current && current.hash !== dbHex(s.last_hash)) {
        // Rewind a bounded slice each tick. Keep the old blocks, logs and retrieval evidence.
        let from = last
        let oldHash: Buffer = s.last_hash
        for (let n = 1; n < maxBlocks && from > start; n++) {
          const {
            rows: [h],
          } = await this.db.query(
            'SELECT parent_hash FROM reader.chain_blocks WHERE chain_id=$1 AND block_hash=$2',
            [this.chain, oldHash],
          )
          const parent = await this.block(from - 1n)
          if (!h || !parent) throw new Error('ANCESTRY_UNAVAILABLE')
          if (parent.hash === dbHex(h.parent_hash)) break
          oldHash = h.parent_hash
          from--
        }
        const {
          rows: [old],
        } = await this.db.query(
          'SELECT 1 FROM reader.chain_blocks WHERE chain_id=$1 AND number>=$2 AND canonical AND finalized LIMIT 1',
          [this.chain, String(from)],
        )
        if (old) return this.halt(s.revision)
        return inTransaction(this.db, async (c) => {
          await this.lock(c, s.revision)
          const {
            rows: [final],
          } = await c.query(
            'SELECT 1 FROM reader.chain_blocks WHERE chain_id=$1 AND number>=$2 AND canonical AND finalized LIMIT 1',
            [this.chain, String(from)],
          )
          if (final) throw new Error('SCAN_CHANGED')
          const prior = await c.query(
            'SELECT block_hash FROM reader.chain_blocks WHERE chain_id=$1 AND number=$2 AND canonical',
            [this.chain, String(from - 1n)],
          )
          await c.query(
            'UPDATE reader.chain_blocks SET canonical=false WHERE chain_id=$1 AND number>=$2 AND canonical AND NOT finalized',
            [this.chain, String(from)],
          )
          const previous = from === start ? null : prior.rows[0]?.block_hash
          if (from > start && !previous) throw new Error('ANCESTRY_UNAVAILABLE')
          await c.query(
            'UPDATE reader.scan_cursors SET last_number=$2,last_hash=$3,revision=revision+1 WHERE context_id=$1',
            [this.ctx, previous ? String(from - 1n) : null, previous],
          )
          return { state: 'REWOUND' }
        })
      }
      if (!current) throw new Error('HEAD_UNAVAILABLE')
    }
    const from = last === null ? start : last + 1n
    const headers: z.output<typeof header>[] = []
    const upto = from + BigInt(maxBlocks) - 1n
    let end = latest.number < upto ? latest.number : upto
    let rangeHash: string | undefined
    let logs: RegistryLog[] = []
    if (end >= from) {
      for (;;) {
        rangeHash = (await this.block(end))?.hash
        if (!rangeHash) throw new Error('HEAD_UNAVAILABLE')
        try {
          const batches = await this.logs(from, end, [
            batchTopics,
            this.manifest.appId,
          ])
          const checkpoints = await this.logs(from, end, [
            checkpointTopic,
            null,
            this.manifest.appId,
          ])
          logs = [...batches, ...checkpoints]
          if (logs.length > 8192) throw new Error('LOG_RANGE_LIMIT')
          break
        } catch (err) {
          if (end === from) throw err
          end = from + (end - from) / 2n
        }
      }
      for (let i = from; i <= end; i++) {
        const b = await this.block(i)
        const parent =
          headers.at(-1)?.hash ?? (s.last_hash ? dbHex(s.last_hash) : null)
        if (!b || (parent && b.parentHash !== parent))
          throw new Error('HEAD_CHANGED')
        headers.push(b)
      }
    }
    const pubs: Awaited<ReturnType<typeof publication>>[] = []
    for (const log of logs) {
      if (
        log.blockNumber < from ||
        log.blockNumber > end ||
        log.blockHash !== headers[Number(log.blockNumber - from)]?.hash
      )
        throw new Error('HEAD_CHANGED')
      pubs.push(await publication(log, this.manifest, this.rpc))
    }
    const tip = headers.at(-1),
      position = tip?.number ?? last
    const finalized = await this.block('finalized')
    if (finalized && finalized.number >= start) {
      const canonical = await this.block(finalized.number)
      if (canonical?.hash !== finalized.hash)
        throw new Error('FINALITY_SOURCE_MISMATCH')
    }
    const advance =
      finalized && position !== null
        ? finalized.number < position
          ? finalized.number
          : position
        : null
    const anchor =
      advance !== null &&
      advance >= start &&
      (s.finalized_number === null || advance > BigInt(s.finalized_number))
        ? await this.block(advance)
        : null
    if (
      tip &&
      (tip.hash !== rangeHash ||
        (await this.block(tip.number))?.hash !== tip.hash)
    )
      throw new Error('HEAD_CHANGED')
    if (!tip && !anchor) return { state: 'IDLE' }
    return inTransaction(this.db, async (c) => {
      await this.lock(c, s.revision)
      for (const b of headers) {
        await c.query(
          `INSERT INTO reader.chain_blocks(chain_id,block_hash,number,parent_hash,timestamp,source_id,canonical) VALUES($1,$2,$3,$4,$5,$6,true)
          ON CONFLICT(chain_id,block_hash) DO UPDATE SET canonical=true WHERE chain_blocks.number=excluded.number AND chain_blocks.parent_hash=excluded.parent_hash`,
          [
            this.chain,
            dbBytes(b.hash),
            String(b.number),
            dbBytes(b.parentHash),
            String(b.timestamp),
            this.source,
          ],
        )
      }
      for (const p of pubs) {
        await persistPublication(c, this.ctx, this.chain, p)
      }
      // Finality attaches only to already indexed canonical blocks.
      if (anchor) {
        const {
          rows: [stored],
        } = await c.query(
          'SELECT block_hash FROM reader.chain_blocks WHERE chain_id=$1 AND number=$2 AND canonical',
          [this.chain, String(anchor.number)],
        )
        if (!stored || dbHex(stored.block_hash) !== anchor.hash)
          throw new Error('HEAD_CHANGED')
        await c.query(
          'UPDATE reader.chain_blocks SET finalized=true WHERE chain_id=$1 AND number<=$2 AND canonical AND NOT finalized',
          [this.chain, String(anchor.number)],
        )
        await c.query(
          'INSERT INTO reader.finality_anchors(context_id,number,block_hash,source_id) VALUES($1,$2,$3,$4)',
          [this.ctx, String(anchor.number), dbBytes(anchor.hash), this.source],
        )
      }
      await c.query(
        `UPDATE reader.scan_cursors SET last_number=coalesce($2,last_number),last_hash=coalesce($3,last_hash),
        finalized_number=coalesce($4,finalized_number),finalized_hash=coalesce($5,finalized_hash),revision=revision+1 WHERE context_id=$1`,
        [
          this.ctx,
          tip ? String(tip.number) : null,
          tip ? dbBytes(tip.hash) : null,
          anchor ? String(anchor.number) : null,
          anchor ? dbBytes(anchor.hash) : null,
        ],
      )
      return {
        state: 'INDEXED',
        blocks: headers.length,
        publications: pubs.length,
      }
    })
  }
}
