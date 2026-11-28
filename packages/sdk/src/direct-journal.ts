import { sha256Hex } from '@blobbus/config'
import { readFileSync } from 'node:fs'
import { type DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { localStore, transaction } from '@blobbus/db/sqlite'
import {
  address,
  bytes32,
  uint64,
  uint256,
  type VerifiedRecord,
  type Bytes32,
  type Address,
} from '@blobbus/protocol'
import type { FamilyEvidence, SendTerms, Transport } from '@blobbus/chain'

const store = localStore(
  0x42424431,
  'direct_migrations',
  readFileSync(new URL('../migrations/001_direct.sql', import.meta.url)),
  'DIRECT_MIGRATION_REQUIRED',
)
const money = z.string().transform(uint256),
  nonce = z.string().transform(uint64),
  hash = z.string().transform(bytes32)
const account = z.object({
  chain_id: money,
  registry: z.string().transform(address),
  app_id: hash,
  payer: z.string().transform(address),
  upstream_payer: z.string().transform(address),
  next_nonce: nonce,
  initial_nonce: nonce,
  total_wei: money,
  reserved_wei: money,
  finalized_wei: money,
  halt: z.string().nullable(),
})
const family = z.object({
  id: z.uuid(),
  request_digest: z.string(),
  batch_hash: hash,
  envelopes: z.string(),
  transport: z.enum(['BLOB', 'CALLDATA']),
  nonce,
  gas_limit: money,
  upper_wei: money,
  per_tx_cap: money,
  revision: z.number().int(),
  state: z.enum([
    'PREPARED',
    'SIGNED',
    'UNKNOWN',
    'SUBMITTED',
    'MINED_SUCCESS',
    'MINED_REVERT',
    'FINAL_SUCCESS',
    'FINAL_REVERT',
  ]),
  canonical_block: hash.nullable(),
  canonical_height: nonce.nullable(),
  canonical_attempt: z.number().int().nullable(),
  actual_wei: money.nullable(),
})
const attempt = z.object({
  generation: z.number().int(),
  max_fee: money,
  tip: money,
  blob_fee: money,
  tx_hash: hash.nullable(),
  network_bytes: z.instanceof(Uint8Array).nullable(),
  network_sha256: z.string().length(64).nullable(),
})
export const encodeAudit = (v: unknown) =>
  JSON.stringify(v, (_key, n) => (typeof n === 'bigint' ? String(n) : n))
export type DirectFamily = z.infer<typeof family>
export type DirectContext = {
  chainId: string
  registry: Address
  appId: string
  payer: Address
  upstreamPayer: Address
  initialNonce: string
  totalWei: string
}
export function provisionDirect(path: string, ctx: DirectContext) {
  uint256(ctx.chainId)
  address(ctx.registry)
  bytes32(ctx.appId)
  address(ctx.upstreamPayer)
  if (ctx.upstreamPayer === ctx.payer)
    throw new Error('DIRECT_SIGNER_NOT_SEPARATE')
  address(ctx.payer)
  uint64(ctx.initialNonce)
  uint256(ctx.totalWei)
  store.migrate(path)
  const db = store.open(path)
  try {
    transaction(db, () => {
      db.prepare(
        "INSERT INTO direct_account VALUES(1,?,?,?,?,?,?,?,?,'0','0',NULL) ON CONFLICT DO NOTHING",
      ).run(
        ctx.chainId,
        ctx.registry,
        ctx.appId,
        ctx.payer,
        ctx.upstreamPayer,
        ctx.initialNonce,
        ctx.initialNonce,
        ctx.totalWei,
      )
      const row = account.parse(
        db.prepare('SELECT * FROM direct_account').get(),
      )
      if (
        row.chain_id !== ctx.chainId ||
        row.registry !== ctx.registry ||
        row.app_id !== ctx.appId ||
        row.payer !== ctx.payer ||
        row.upstream_payer !== ctx.upstreamPayer ||
        row.initial_nonce !== ctx.initialNonce ||
        row.total_wei !== ctx.totalWei
      )
        throw new Error('DIRECT_CONTEXT_MISMATCH')
    })
  } finally {
    db.close()
  }
}
export interface DirectIntent {
  id: string
  digest: string
  batchHash: string
  envelopes: string
  transport: Transport
  upper: bigint
  perTxCap: bigint
  records: readonly VerifiedRecord[]
  terms: Omit<SendTerms, 'nonce'>
  decision: unknown
  nowMs: number
}
export class DirectJournal {
  private readonly db: DatabaseSync
  constructor(path: string) {
    this.db = store.open(path)
  }
  close() {
    this.db.close()
  }
  account() {
    return account.parse(this.db.prepare('SELECT * FROM direct_account').get())
  }
  family(id: string) {
    const r = this.db
      .prepare('SELECT * FROM direct_families WHERE id=?')
      .get(z.uuid().parse(id))
    if (!r) throw new Error('DIRECT_PLAN_NOT_FOUND')
    return family.parse(r)
  }
  openFamilies() {
    return this.db
      .prepare(
        "SELECT id FROM direct_families WHERE state NOT IN ('FINAL_SUCCESS','FINAL_REVERT') ORDER BY length(nonce),nonce",
      )
      .all()
      .map((r) => String(r.id))
  }
  attempts(id: string) {
    return this.db
      .prepare(
        'SELECT * FROM direct_attempts WHERE family_id=? ORDER BY generation',
      )
      .all(id)
      .map((r) => attempt.parse(r))
  }
  firstSeen(id: string, digest: string, nowMs: number) {
    return transaction(this.db, () => {
      this.db
        .prepare(
          'INSERT INTO direct_requests VALUES(?,?,?) ON CONFLICT DO NOTHING',
        )
        .run(id, digest, nowMs)
      const row = this.db
        .prepare(
          'SELECT request_digest,first_seen_ms FROM direct_requests WHERE id=?',
        )
        .get(id)!
      if (row.request_digest !== digest)
        throw new Error('IDEMPOTENCY_KEY_MISMATCH')
      return Number(row.first_seen_ms)
    })
  }
  existing(id: string, digest: string) {
    const r = this.db
      .prepare('SELECT request_digest FROM direct_families WHERE id=?')
      .get(id)
    if (!r) return false
    if (r.request_digest !== digest) throw new Error('IDEMPOTENCY_KEY_MISMATCH')
    return true
  }
  recognized(lane: string, seq: bigint, eventId: string) {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM direct_members m JOIN direct_families f ON f.id=m.family_id WHERE m.lane_id=? AND m.sequence=? AND m.event_id=? AND f.state='FINAL_SUCCESS'",
        )
        .get(lane, String(seq), eventId),
    )
  }
  halt(reason: string) {
    this.db
      .prepare('UPDATE direct_account SET halt=coalesce(halt,?)')
      .run(reason)
  }
  reserve(
    i: DirectIntent,
    observed: { latest: bigint; pending: bigint },
    balance: bigint,
  ) {
    const outcome = transaction(this.db, () => {
      if (this.existing(i.id, i.digest)) return
      const a = this.account()
      if (a.halt) throw new Error(a.halt)
      if (
        this.db
          .prepare(
            "SELECT 1 FROM direct_families WHERE state IN ('PREPARED','SIGNED','UNKNOWN','SUBMITTED') LIMIT 1",
          )
          .get()
      )
        throw new Error('SENDER_BUSY')
      const next = BigInt(a.next_nonce)
      if (observed.latest !== next || observed.pending !== next) {
        if (observed.latest > next || observed.pending > next) {
          this.halt('UNEXPECTED_NONCE_CONSUMED')
          return 'UNEXPECTED_NONCE_CONSUMED'
        }
        throw new Error('NONCE_OBSERVATION_STALE')
      }
      const reserved = BigInt(a.reserved_wei) + i.upper
      if (
        i.upper > i.perTxCap ||
        reserved + BigInt(a.finalized_wei) > BigInt(a.total_wei)
      )
        throw new Error('BUDGET_EXHAUSTED')
      if (reserved > balance) throw new Error('INSUFFICIENT_BALANCE')
      const occupied = this.db.prepare(
        "SELECT m.event_id FROM direct_members m JOIN direct_families f ON f.id=m.family_id WHERE m.lane_id=? AND m.sequence=? AND f.state<>'FINAL_REVERT'",
      )
      for (const e of i.records)
        if (occupied.get(e.laneId, String(e.record.sequence)))
          throw new Error('DIRECT_POSITION_RESERVED')
      this.db
        .prepare(
          `INSERT INTO direct_families(id,request_digest,batch_hash,envelopes,transport,nonce,gas_limit,upper_wei,per_tx_cap,decision,state,created_at_ms)
        VALUES(?,?,?,?,?,?,?,?,?,?,'PREPARED',?)`,
        )
        .run(
          i.id,
          i.digest,
          i.batchHash,
          i.envelopes,
          i.transport,
          String(next),
          String(i.terms.gasLimit),
          String(i.upper),
          String(i.perTxCap),
          encodeAudit(i.decision),
          i.nowMs,
        )
      const insert = this.db.prepare(
        'INSERT INTO direct_members VALUES(?,?,?,?)',
      )
      for (const e of i.records)
        insert.run(i.id, e.eventId, e.laneId, String(e.record.sequence))
      this.db
        .prepare(
          'INSERT INTO direct_attempts(family_id,generation,max_fee,tip,blob_fee) VALUES(?,0,?,?,?)',
        )
        .run(
          i.id,
          String(i.terms.maxFeePerGas),
          String(i.terms.maxPriorityFeePerGas),
          String(i.terms.maxFeePerBlobGas),
        )
      this.db
        .prepare("INSERT INTO direct_ledger VALUES(?,0,'RESERVE',?)")
        .run(i.id, String(i.upper))
      this.db
        .prepare('UPDATE direct_account SET next_nonce=?,reserved_wei=?')
        .run(uint64(String(next + 1n)), String(reserved))
    })
    if (outcome) throw new Error(outcome)
  }
  private change(id: string, rev: number, state: DirectFamily['state']) {
    const r = this.db
      .prepare(
        'UPDATE direct_families SET state=?,revision=revision+1 WHERE id=? AND revision=?',
      )
      .run(state, id, rev)
    if (!r.changes) throw new Error('STALE_DIRECT_PLAN')
  }
  signed(
    f: DirectFamily,
    gen: number,
    raw: {
      hash: string
      digest: string
      rawTransaction: string
      networkBytes: string
    },
  ) {
    transaction(this.db, () => {
      if (this.account().halt) throw new Error('SENDER_HALTED')
      this.change(f.id, f.revision, 'SIGNED')
      const r = this.db
        .prepare(
          'UPDATE direct_attempts SET tx_hash=?,digest=?,network_sha256=?,raw_tx=?,network_bytes=? WHERE family_id=? AND generation=? AND tx_hash IS NULL',
        )
        .run(
          raw.hash,
          raw.digest,
          sha256Hex(Buffer.from(raw.networkBytes.slice(2), 'hex')),
          Buffer.from(raw.rawTransaction.slice(2), 'hex'),
          Buffer.from(raw.networkBytes.slice(2), 'hex'),
          f.id,
          gen,
        )
      if (!r.changes) throw new Error('STALE_DIRECT_PLAN')
    })
  }
  replace(
    f: DirectFamily,
    previousHash: Bytes32,
    fees: { maxFee: bigint; tip: bigint; blobFee: bigint },
    balance: bigint,
  ) {
    return transaction(this.db, () => {
      const a = this.account()
      if (a.halt) throw new Error(a.halt)
      const old = this.attempts(f.id).at(-1)!
      if (f.state !== 'SUBMITTED' || old.tx_hash !== previousHash)
        throw new Error('REPLACEMENT_STALE')
      if (
        fees.maxFee <= BigInt(old.max_fee) ||
        fees.tip <= BigInt(old.tip) ||
        fees.tip > fees.maxFee ||
        (f.transport === 'BLOB'
          ? fees.blobFee <= BigInt(old.blob_fee)
          : fees.blobFee !== 0n)
      )
        throw new Error('INVALID_REPLACEMENT_FEES')
      const upper =
        BigInt(f.gas_limit) * fees.maxFee +
        (f.transport === 'BLOB' ? 131072n * fees.blobFee : 0n)
      const delta = upper - BigInt(f.upper_wei),
        reserved = BigInt(a.reserved_wei) + delta
      if (
        upper > BigInt(f.per_tx_cap) ||
        reserved + BigInt(a.finalized_wei) > BigInt(a.total_wei)
      )
        throw new Error('BUDGET_EXHAUSTED')
      if (reserved > balance) throw new Error('INSUFFICIENT_BALANCE')
      const gen = old.generation + 1
      this.change(f.id, f.revision, 'PREPARED')
      this.db
        .prepare(
          'INSERT INTO direct_attempts(family_id,generation,max_fee,tip,blob_fee) VALUES(?,?,?,?,?)',
        )
        .run(
          f.id,
          gen,
          String(fees.maxFee),
          String(fees.tip),
          String(fees.blobFee),
        )
      this.db
        .prepare('UPDATE direct_families SET upper_wei=? WHERE id=?')
        .run(String(upper), f.id)
      this.db
        .prepare('UPDATE direct_account SET reserved_wei=?')
        .run(String(reserved))
      this.db
        .prepare("INSERT INTO direct_ledger VALUES(?,?,'RESERVE',?)")
        .run(f.id, gen, String(delta))
      return gen
    })
  }
  beginSend(f: DirectFamily, gen: number, ms: number) {
    transaction(this.db, () => {
      if (this.account().halt) throw new Error('SENDER_HALTED')
      this.change(f.id, f.revision, 'UNKNOWN')
      this.db
        .prepare(
          "INSERT INTO direct_sends(family_id,generation,observed_at_ms,outcome) VALUES(?,?,?,'BROADCAST_INTENT')",
        )
        .run(f.id, gen, ms)
    })
  }
  endSend(
    id: string,
    gen: number,
    expectedRevision: number,
    accepted: boolean,
    ms: number,
  ) {
    transaction(this.db, () => {
      this.db
        .prepare(
          'INSERT INTO direct_sends(family_id,generation,observed_at_ms,outcome) VALUES(?,?,?,?)',
        )
        .run(id, gen, ms, accepted ? 'RPC_ACCEPTED' : 'RPC_UNKNOWN')
      if (accepted)
        this.db
          .prepare(
            "UPDATE direct_families SET state='SUBMITTED',revision=revision+1 WHERE id=? AND revision=? AND state='UNKNOWN'",
          )
          .run(id, expectedRevision)
    })
  }
  observe(f: DirectFamily, e: FamilyEvidence) {
    const status = transaction(this.db, () => {
      const current = this.family(f.id)
      if (current.revision !== f.revision) throw new Error('STALE_DIRECT_PLAN')
      const a = this.account(),
        m = e.mined
      if (f.state.startsWith('FINAL_')) return
      if (
        !m &&
        (e.nonces.latest > BigInt(f.nonce) ||
          (!e.pending.length && e.nonces.pending > BigInt(f.nonce)))
      ) {
        this.halt('UNEXPECTED_NONCE_CONSUMED')
        return 'UNEXPECTED_NONCE_CONSUMED'
      }
      if (f.canonical_block && f.canonical_block !== m?.receipt.blockHash) {
        this.db
          .prepare(
            'UPDATE direct_receipts SET canonical=0 WHERE family_id=? AND block_hash=?',
          )
          .run(f.id, f.canonical_block)
      }
      if (!m) {
        const latest = this.db
          .prepare(
            'SELECT generation FROM direct_attempts WHERE family_id=? ORDER BY generation DESC LIMIT 1',
          )
          .get(f.id)!
        const next = e.pending.includes(String(latest.generation))
          ? 'SUBMITTED'
          : f.state === 'PREPARED' || f.state === 'SIGNED'
            ? f.state
            : 'UNKNOWN'
        if (next !== f.state || f.canonical_block) {
          this.change(f.id, f.revision, next)
          this.db
            .prepare(
              'UPDATE direct_families SET canonical_block=NULL,canonical_height=NULL,canonical_attempt=NULL,actual_wei=NULL WHERE id=?',
            )
            .run(f.id)
        }
        return
      }
      const r = m.receipt,
        gen = Number(m.attemptId)
      if (r.actualWei > BigInt(f.upper_wei))
        throw new Error('RECEIPT_COST_EXCEEDS_RESERVATION')
      this.db
        .prepare(
          `INSERT INTO direct_receipts VALUES(?,?,?,1,?,?) ON CONFLICT(family_id,hash,block_hash) DO UPDATE SET canonical=1,finalized=excluded.finalized,receipt=excluded.receipt`,
        )
        .run(f.id, r.hash, r.blockHash, Number(r.finalized), encodeAudit(r))
      this.change(
        f.id,
        f.revision,
        r.finalized
          ? r.success
            ? 'FINAL_SUCCESS'
            : 'FINAL_REVERT'
          : r.success
            ? 'MINED_SUCCESS'
            : 'MINED_REVERT',
      )
      this.db
        .prepare(
          'UPDATE direct_families SET canonical_block=?,canonical_height=?,canonical_attempt=?,actual_wei=? WHERE id=?',
        )
        .run(r.blockHash, String(r.blockNumber), gen, String(r.actualWei), f.id)
      if (r.finalized) {
        this.db
          .prepare(
            "INSERT INTO direct_ledger VALUES(?,?,'RELEASE',?),(?,?,'ACTUAL',?)",
          )
          .run(f.id, gen, f.upper_wei, f.id, gen, String(r.actualWei))
        this.db
          .prepare('UPDATE direct_account SET reserved_wei=?,finalized_wei=?')
          .run(
            String(BigInt(a.reserved_wei) - BigInt(f.upper_wei)),
            String(BigInt(a.finalized_wei) + r.actualWei),
          )
      }
    })
    if (status) throw new Error(status)
  }
}
