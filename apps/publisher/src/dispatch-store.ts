import { cancelPrepared } from './reconciliation.js'
import { assertResearchPreparation, type ResearchDecision } from './research-comparator.js'
import { finishFlush } from './scheduler-flush.js'
import type { decideWait, Predictor, WaitInput } from '@blobbus/scheduler'
import { applyFairProgress } from './fair-state.js'
import { signedCheckpoint, verifyCheckpoint } from '@blobbus/config/checkpoint'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  address,
  bytes32,
  decodeCanonicalBatch,
  verifyRecord,
  uint64,
  type Bytes32,
  type Signature65,
} from '@blobbus/protocol'
import { RecordVerificationPool } from '@blobbus/protocol/node-verifier'
import type { ApplicationManifest } from '@blobbus/config'
import {
  createElectraSidecar,
  electraVersionedHash,
  registryBatch,
  signRegistryTransaction,
  signCheckpointTransaction,
  type estimateCheckpoint,
  priceTransports,
  type estimateRegistryBatch,
} from '@blobbus/chain'
import {
  dbBytes,
  dbHex,
  guardedAccount,
  inTransaction,
  type SenderLease,
} from './sender-account.js'
import type {
  QueuePlan,
  discoverFifoPlan,
  discoverWeightedPlan,
} from './queue-plan.js'

type Estimate = Awaited<ReturnType<typeof estimateRegistryBatch>>
export interface NonceObservation {
  latest: bigint
  pending: bigint
}
export interface DispatchPrediction {
  version: 'ewma-v1'
  state: Predictor
  input: WaitInput
  decision: ReturnType<typeof decideWait>
}
export interface PrepareInput {
  research?: ResearchDecision
  prediction?: DispatchPrediction
  operationId: string
  flushId?: string
  fair?: Awaited<ReturnType<typeof discoverWeightedPlan>>
  selection?: Awaited<ReturnType<typeof discoverFifoPlan>>
  plan: QueuePlan
  estimate: Estimate
  tip: bigint
  nonces: NonceObservation
}
const asJson = (input: unknown) =>
  JSON.stringify(input, (_key, v) => (typeof v === 'bigint' ? v.toString() : v))

async function checkSelection(c: PoolClient, ctx: string, plan: QueuePlan) {
  const { rows } = await c.query(
    `SELECT q.event_id,q.revision,q.state,q.sequence,q.lane_pk,q.not_before<=clock_timestamp() eligible,
    l.blocked_reason,e.previous_event_id,pub.resolution AS previous_resolution
    FROM publisher.queue_items q JOIN publisher.lane_admission_state l USING(lane_pk)
    JOIN publisher.event_contents e USING(context_id,event_id)
    LEFT JOIN publisher.queue_items p ON p.context_id=q.context_id AND p.event_id=e.previous_event_id AND p.lane_pk=q.lane_pk AND p.sequence+1=q.sequence
    LEFT JOIN publisher.nonce_families pub ON pub.batch_id=p.batch_id
    WHERE q.context_id=$1 AND q.event_id=ANY($2::bytea[]) ORDER BY q.lane_pk,q.sequence FOR UPDATE OF q`,
    [ctx, plan.members.map((m) => dbBytes(m.id))],
  )
  const byId = new Map(rows.map((r) => [dbHex(r.event_id), r]))
  const selected = new Set<Bytes32>()
  for (const m of plan.members) {
    const q = byId.get(m.id)
    if (
      !q ||
      q.state !== 'QUEUED' ||
      q.revision !== m.revision ||
      q.blocked_reason ||
      !q.eligible
    )
      throw new Error('STALE_PLAN')
    if (
      q.sequence !== '1' &&
      !selected.has(bytes32(dbHex(q.previous_event_id))) &&
      !['MINED_SUCCESS', 'FINAL_SUCCESS'].includes(q.previous_resolution)
    )
      throw new Error('PREFIX_BLOCKED')
    selected.add(m.id)
  }
}
async function lockContext(c: PoolClient, ctx: string) {
  const {
    rows: [r],
  } = await c.query(
    'SELECT config_digest,policy_version,global_count,dispatch_paused FROM publisher.admission_counters WHERE context_id=$1 FOR UPDATE',
    [ctx],
  )
  if (!r) throw new Error('CONTEXT_MISMATCH')
  if (r.dispatch_paused) throw new Error('DISPATCH_PAUSED')
  return r
}

async function senderAllocation(
  c: PoolClient,
  ctx: string,
  accountId: string,
  nextNonce: string,
  pausedReason: string | null,
  nonces: NonceObservation,
) {
  if (pausedReason) throw new Error(pausedReason)
  if (
    (
      await c.query(
        "SELECT 1 FROM publisher.nonce_families WHERE signer_account_id=$1 AND resolution='OPEN' LIMIT 1",
        [accountId],
      )
    ).rowCount
  )
    throw new Error('SENDER_BUSY')
  const nonce = BigInt(nextNonce)
  if (nonces.latest > nonce) {
    await c.query(
      "UPDATE publisher.signer_accounts SET paused_reason='UNEXPECTED_NONCE_CONSUMED' WHERE id=$1",
      [accountId],
    )
    return null
  }
  if (nonces.latest !== nonce || nonces.pending !== nonce)
    throw new Error('NONCE_RECONCILIATION_REQUIRED')
  const {
    rows: [funds],
  } = await c.query(
    'SELECT * FROM publisher.sender_budgets WHERE context_id=$1 AND account_id=$2 FOR UPDATE',
    [ctx, accountId],
  )
  if (!funds) throw new Error('SENDER_CONFIGURATION_MISMATCH')
  return { nonce, funds }
}
async function reserveAttempt(
  c: PoolClient,
  ctx: string,
  lease: SenderLease,
  familyId: string,
  attemptId: string,
  maxFee: bigint,
  tip: bigint,
  blobFee: bigint,
  upper: bigint,
) {
  await c.query(
    `INSERT INTO publisher.tx_attempts(id,family_id,generation,state,max_fee,tip,blob_fee,fence_at_write) VALUES($1,$2,0,'PREPARED',$3,$4,$5,$6)`,
    [
      attemptId,
      familyId,
      String(maxFee),
      String(tip),
      String(blobFee),
      lease.token,
    ],
  )
  await c.query(
    "INSERT INTO publisher.budget_ledger(context_id,account_id,family_id,attempt_id,kind,amount_wei) VALUES($1,$2,$3,$4,'RESERVE',$5)",
    [ctx, lease.accountId, familyId, attemptId, String(upper)],
  )
  await c.query(
    'UPDATE publisher.sender_budgets SET reserved_wei=reserved_wei+$3,revision=revision+1 WHERE context_id=$1 AND account_id=$2',
    [ctx, lease.accountId, String(upper)],
  )
  await guardedAccount(c, lease)
  await c.query(
    'UPDATE publisher.signer_accounts SET next_nonce=next_nonce+1 WHERE id=$1',
    [lease.accountId],
  )
}
export class DispatchStore {
  constructor(
    readonly db: Pool,
    readonly contextId: string,
    readonly manifest: ApplicationManifest,
    readonly policyDigest: string,
  ) {}
  async funds(accountId: string) {
    const {
      rows: [r],
    } = await this.db.query(
      'SELECT * FROM publisher.sender_budgets WHERE context_id=$1 AND account_id=$2',
      [this.contextId, accountId],
    )
    if (!r) throw new Error('SENDER_CONFIGURATION_MISMATCH')
    return {
      totalBudget: BigInt(r.total_wei),
      activeUpperReservations: BigInt(r.reserved_wei),
      finalizedDebits: BigInt(r.finalized_wei),
    }
  }
  async recordWait(
    lease: SenderLease,
    fair: Awaited<ReturnType<typeof discoverWeightedPlan>>,
    prediction: DispatchPrediction,
    globalCap: number,
  ) {
    const { decision } = prediction
    if (decision.action !== 'WAIT') throw new Error('INVALID_WAIT')
    const ctx = this.contextId
    return inTransaction(this.db, async (c) => {
      const policy = await lockContext(c, ctx)
      if (policy.config_digest.toString('hex') !== this.policyDigest)
        throw new Error('POLICY_CHANGED')
      const sender = await guardedAccount(c, lease)
      if (
        sender.paused_reason ||
        (
          await c.query(
            "SELECT 1 FROM publisher.nonce_families WHERE signer_account_id=$1 AND resolution='OPEN'",
            [sender.id],
          )
        ).rowCount
      )
        throw new Error('SENDER_BUSY')
      const balances = (
        await c.query(
          'SELECT total_wei,reserved_wei,finalized_wei FROM publisher.sender_budgets WHERE context_id=$1 AND account_id=$2',
          [ctx, sender.id],
        )
      ).rows[0]
      if (
        !balances ||
        BigInt(balances.total_wei) !== prediction.input.funds.totalBudget ||
        BigInt(balances.reserved_wei) !==
          prediction.input.funds.activeUpperReservations ||
        BigInt(balances.finalized_wei) !==
          prediction.input.funds.finalizedDebits
      )
        return false
      if (policy.global_count * 5 >= globalCap * 4) return false
      const safe = await c.query(
        `SELECT 1 WHERE clock_timestamp()< $2::timestamptz AND
        (SELECT min(effective_deadline) FROM publisher.lane_queue_heads WHERE context_id=$1 AND not_before<=clock_timestamp())>
        $2::timestamptz + $3::int*interval '1 millisecond'`,
        [ctx, new Date(decision.wakeAtMs), prediction.input.guardMs],
      )
      if (!safe.rowCount) return false
      const cas = await c.query(
        'UPDATE publisher.scheduler_state SET lane_cursor=$3,discovery_producer_cursor=$4,revision=revision+1 WHERE context_id=$1 AND revision=$2',
        [
          ctx,
          fair.revision,
          fair.nextLane ? dbBytes(fair.nextLane) : null,
          fair.nextProducer ? dbBytes(fair.nextProducer) : null,
        ],
      )
      if (!cas.rowCount) throw new Error('STALE_SCHEDULER_STATE')
      await c.query(
        'INSERT INTO publisher.scheduler_waits(context_id,policy_version,base_revision,wake_at,decision) VALUES($1,$2,$3,$4,$5)',
        [
          ctx,
          policy.policy_version,
          fair.revision,
          new Date(decision.wakeAtMs),
          asJson({
            prediction,
            selection: fair,
            policyDigest: this.policyDigest,
          }),
        ],
      )
      return true
    })
  }
  async recordFairProgress(
    lease: SenderLease,
    fair: Awaited<ReturnType<typeof discoverWeightedPlan>>,
  ) {
    if (
      fair.result.service.length ||
      (!fair.result.visitLimitReached && !fair.result.producerPageExhausted) ||
      !fair.initial.length
    )
      throw new Error('INVALID_PROGRESS_PLAN')
    return inTransaction(this.db, async (c) => {
      const policy = await lockContext(c, this.contextId)
      const sender = await guardedAccount(c, lease)
      if (policy.config_digest.toString('hex') !== this.policyDigest)
        throw new Error('POLICY_CHANGED')
      if (
        sender.paused_reason ||
        (
          await c.query(
            "SELECT 1 FROM publisher.nonce_families WHERE signer_account_id=$1 AND resolution='OPEN'",
            [sender.id],
          )
        ).rowCount
      )
        throw new Error('SENDER_BUSY')
      await applyFairProgress(c, this.contextId, fair)
    })
  }
  async prepare(lease: SenderLease, input: PrepareInput) {
    const { plan, estimate, nonces } = input,
      ctx = this.contextId
    const { batch, members } = plan
    if (input.research && (input.research.encodedBytes !== batch.byteLength ||
        input.research.eventIds.length !== batch.eventIds.length ||
        input.research.eventIds.some((id, i) => id !== batch.eventIds[i])))
      throw Error('RESEARCH_PLAN_MISMATCH')
    if (
      (input.selection &&
        (input.selection.plan.encodedBytes !== batch.byteLength ||
          input.selection.plan.eventIds.length !== batch.eventIds.length ||
          input.selection.plan.eventIds.some(
            (id, i) => id !== batch.eventIds[i],
          ))) ||
      estimate.batchHash !== batch.hash ||
      batch.chainId !== this.manifest.domain.chainId ||
      batch.registry !== this.manifest.domain.verifyingContract ||
      batch.appId !== this.manifest.appId ||
      batch.eventIds.length !== members.length ||
      batch.eventIds.some((id, i) => members[i]?.id !== id)
    )
      throw new Error('PLAN_MISMATCH')
    const fair = input.fair?.result
    if (
      fair &&
      (input.selection ||
        fair.encodedBytes !== batch.byteLength ||
        fair.service.length !== members.length ||
        fair.service.some(
          (v, i) =>
            v.eventId !== members[i]!.id || v.bytes !== members[i]!.marginal,
        ))
    )
      throw new Error('PLAN_MISMATCH')
    uint64(String(nonces.latest))
    uint64(String(nonces.pending))
    const selected = estimate.prices.selected
    if (!selected) throw new Error('NO_FEASIBLE_TRANSPORT')
    const transport = selected.transport
    const versionedHash =
      transport === 'BLOB' ? electraVersionedHash(batch) : null
    const gas = transport === 'BLOB' ? estimate.blob : estimate.calldata
    if (!gas || input.tip < 0n || input.tip > estimate.quote.maxFeePerGas)
      throw new Error('INVALID_FEE_TERMS')
    const result = await inTransaction(this.db, async (c) => {
      const policy = await lockContext(c, ctx)
      const a = await guardedAccount(c, lease)
      await assertResearchPreparation(c, ctx, input.research)
      if (policy.config_digest.toString('hex') !== this.policyDigest)
        throw new Error('POLICY_CHANGED')
      const existing = await c.query(
        `SELECT f.id,b.batch_hash,b.transport FROM publisher.nonce_families f JOIN publisher.batches b ON b.id=f.batch_id
        WHERE f.id=$1 AND f.context_id=$2 AND f.signer_account_id=$3`,
        [input.operationId, ctx, a.id],
      )
      if (existing.rows[0]) {
        if (
          dbHex(existing.rows[0].batch_hash) !== batch.hash ||
          existing.rows[0].transport !== transport
        )
          throw new Error('OPERATION_MISMATCH')
        return { familyId: input.operationId }
      }
      const allocation = await senderAllocation(
        c,
        ctx,
        a.id,
        a.next_nonce,
        a.paused_reason,
        nonces,
      )
      if (!allocation) return { error: 'UNEXPECTED_NONCE_CONSUMED' }
      const { nonce, funds } = allocation
      const prices = priceTransports(
        estimate.quote,
        {
          balance: estimate.balance,
          totalBudget: BigInt(funds.total_wei),
          activeUpperReservations: BigInt(funds.reserved_wei),
          finalizedDebits: BigInt(funds.finalized_wei),
        },
        estimate.calldata,
        estimate.blob,
        estimate.requiredTransport,
      )
      const price = transport === 'BLOB' ? prices.blob : prices.calldata
      if (!price.feasible) throw new Error(price.reason)
      if (
        prices.selected?.transport !== transport ||
        price.upperWei !== selected.upperWei
      )
        throw new Error('STALE_PLAN')
      await checkSelection(c, ctx, plan)
      if (input.fair) await applyFairProgress(c, ctx, input.fair)
      const batchId = randomUUID(),
        attemptId = randomUUID(),
        familyId = input.operationId
      await c.query(
        `INSERT INTO publisher.batches(id,context_id,batch_hash,batch_bytes,byte_length,message_count,transport,policy_version,decision)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          batchId,
          ctx,
          dbBytes(batch.hash),
          dbBytes(batch.bytes),
          batch.byteLength,
          batch.messageCount,
          transport,
          policy.policy_version,
          asJson({
            algorithm: input.research?.preset ?? (input.prediction
              ? 'blobbus_v1'
              : fair
                ? 'EDF_DRR'
                : 'FIFO_GUARD'),
            researchComparison: input.research,
            prediction: input.prediction,
            selection: input.fair ?? input.selection,
            estimate,
            budgetRevision: funds.revision,
            totalBudgetWei: funds.total_wei,
            reservedBeforeWei: funds.reserved_wei,
            finalizedBeforeWei: funds.finalized_wei,
            policyDigest: this.policyDigest,
            manifestDigest: this.manifest.digest,
            nonces,
          }),
        ],
      )
      const marginal = batch.byteLength - 224
      const attribution = members.map(
        (m) => m.marginal + Math.floor((224 * m.marginal) / marginal),
      )
      const first = members.reduce(
        (low, m, i) => (m.id < members[low]!.id ? i : low),
        0,
      )
      attribution[first] =
        attribution[first]! +
        batch.byteLength -
        attribution.reduce((n, v) => n + v, 0)
      const ids = members.map((m) => dbBytes(m.id))
      await c.query(
        `INSERT INTO publisher.batch_members(batch_id,context_id,event_id,signature_id,record_index,attribution_bytes,marginal_bytes,selection_class)
        SELECT $1,$2,id,sig,ord-1,bytes,marginal,source FROM unnest($3::bytea[],$4::uuid[],$5::integer[],$6::integer[],$7::text[]) WITH ORDINALITY m(id,sig,bytes,marginal,source,ord)`,
        [
          batchId,
          ctx,
          ids,
          members.map((m) => m.signatureId),
          attribution,
          members.map((m) => m.marginal),
          members.map((_, i) => fair?.service[i]?.source ?? 'FIFO'),
        ],
      )
      await c.query(
        `INSERT INTO publisher.batch_reservations SELECT $1,$2,id,debit,'ACTIVE' FROM unnest($3::bytea[],$4::integer[]) ids(id,debit)`,
        [
          batchId,
          ctx,
          ids,
          members.map((m, i) =>
            fair?.service[i]?.source === 'DRR' ? m.marginal : 0,
          ),
        ],
      )
      await c.query(
        `UPDATE publisher.queue_items SET state='RESERVED',batch_id=$1,revision=revision+1 WHERE context_id=$2 AND event_id=ANY($3::bytea[])`,
        [batchId, ctx, ids],
      )
      await c.query(
        `INSERT INTO publisher.nonce_families(id,context_id,signer_account_id,account_nonce,batch_id,gas_limit,blob_versioned_hash) VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [
          familyId,
          ctx,
          a.id,
          String(nonce),
          batchId,
          String(gas.gasLimit),
          versionedHash ? dbBytes(versionedHash) : null,
        ],
      )
      await reserveAttempt(
        c,
        ctx,
        lease,
        familyId,
        attemptId,
        estimate.quote.maxFeePerGas,
        input.tip,
        versionedHash ? estimate.quote.maxFeePerBlobGas : 0n,
        price.upperWei,
      )
      if (input.flushId)
        await finishFlush(c, ctx, input.flushId, {
          state: 'PREPARED',
          familyId,
        })
      return { familyId }
    })
    if (result.error) throw new Error(result.error)
    return result.familyId!
  }

  async prepareCheckpoint(
    lease: SenderLease,
    operationId: string,
    estimate: Awaited<ReturnType<typeof estimateCheckpoint>>,
    nonces: NonceObservation,
    payer: string,
    flushId?: string,
  ) {
    const ctx = this.contextId
    const result = await inTransaction(this.db, async (c) => {
      const policy = await lockContext(c, ctx)
      const a = await guardedAccount(c, lease)
      if (policy.config_digest.toString('hex') !== this.policyDigest)
        throw new Error('POLICY_CHANGED')
      if (
        dbHex(a.address) !== payer ||
        BigInt(a.chain_id) !== this.manifest.domain.chainId
      )
        throw new Error('SENDER_CONFIGURATION_MISMATCH')
      const job = (
        await c.query(
          'SELECT id FROM publisher.checkpoint_relay_jobs WHERE id=$1 AND context_id=$2',
          [operationId, ctx],
        )
      ).rows[0]
      if (!job) throw new Error('CHECKPOINT_NOT_FOUND')
      const existing = (
        await c.query(
          "SELECT id FROM publisher.nonce_families WHERE checkpoint_operation_id=$1 AND resolution<>'CANCELLED'",
          [operationId],
        )
      ).rows[0]
      if (existing) return { familyId: String(existing.id) }
      const allocation = await senderAllocation(
        c,
        ctx,
        a.id,
        a.next_nonce,
        a.paused_reason,
        nonces,
      )
      if (!allocation) return { error: 'UNEXPECTED_NONCE_CONSUMED' }
      const { nonce, funds } = allocation,
        upper = estimate.gasLimit * estimate.maxFee
      if (
        BigInt(funds.reserved_wei) + BigInt(funds.finalized_wei) + upper >
        BigInt(funds.total_wei)
      )
        throw new Error('BUDGET_EXHAUSTED')
      if (upper > estimate.balance) throw new Error('INSUFFICIENT_BALANCE')
      const familyId = flushId ?? randomUUID()
      await c.query(
        'INSERT INTO publisher.nonce_families(id,context_id,signer_account_id,account_nonce,checkpoint_operation_id,gas_limit) VALUES($1,$2,$3,$4,$5,$6)',
        [
          familyId,
          ctx,
          a.id,
          String(nonce),
          operationId,
          String(estimate.gasLimit),
        ],
      )
      await reserveAttempt(
        c,
        ctx,
        lease,
        familyId,
        randomUUID(),
        estimate.maxFee,
        estimate.tip,
        0n,
        upper,
      )
      if (flushId)
        await finishFlush(c, ctx, flushId, { state: 'PREPARED', familyId })
      return { familyId }
    })
    if (result.error) throw new Error(result.error)
    return result.familyId!
  }

  private async attempt(familyId: string, accountId: string) {
    const {
      rows: [r],
    } = await this.db.query(
      `SELECT t.*,f.account_nonce,f.gas_limit,f.blob_versioned_hash,b.batch_bytes,b.batch_hash,b.message_count,b.transport,
      a.address,b.id AS batch_id,j.statement,j.checkpoint_id FROM publisher.nonce_families f JOIN publisher.tx_attempts t ON t.family_id=f.id
      LEFT JOIN publisher.checkpoint_relay_jobs j ON j.id=f.checkpoint_operation_id LEFT JOIN publisher.batches b ON b.id=f.batch_id JOIN publisher.signer_accounts a ON a.id=f.signer_account_id
      WHERE f.id=$1 AND f.context_id=$2 AND a.id=$3 ORDER BY t.generation DESC LIMIT 1`,
      [familyId, this.contextId, accountId],
    )
    if (!r) throw new Error('ATTEMPT_NOT_FOUND')
    return r
  }

  async sign(
    lease: SenderLease,
    familyId: string,
    signDigest: (digest: Bytes32) => Promise<Signature65>,
    verificationPool?: RecordVerificationPool,
  ) {
    const row = await this.attempt(familyId, lease.accountId)
    if (row.tx_hash) return bytes32(dbHex(row.tx_hash))
    if (row.state !== 'PREPARED') throw new Error('ATTEMPT_STATE_CHANGED')
    const checkSigning = async (c: PoolClient) => {
      const policy = await lockContext(c, this.contextId)
      const account = await guardedAccount(c, lease)
      if (account.paused_reason) throw new Error(account.paused_reason)
      if (policy.config_digest.toString('hex') !== this.policyDigest)
        throw new Error('POLICY_CHANGED')
      if (row.checkpoint_id) return
      const {
        rows: [ok],
      } = await c.query(
        `SELECT b.message_count,count(*) FILTER(WHERE (q.state='RESERVED' OR ($2::int>0 AND q.state='DISPATCHED')) AND q.batch_id=b.id AND a.blocked_reason IS NULL)::int AS eligible
        FROM publisher.batches b JOIN publisher.batch_members m ON m.batch_id=b.id
        JOIN publisher.queue_items q ON q.context_id=m.context_id AND q.event_id=m.event_id
        JOIN publisher.lane_admission_state a ON a.lane_pk=q.lane_pk
        WHERE b.id=$1 GROUP BY b.id`,
        [row.batch_id, row.generation],
      )
      if (!ok || ok.eligible !== ok.message_count) throw new Error('STALE_PLAN')
    }
    await inTransaction(this.db, checkSigning)
    const terms = {
      nonce: BigInt(row.account_nonce),
      gasLimit: BigInt(row.gas_limit),
      maxFeePerGas: BigInt(row.max_fee),
      maxPriorityFeePerGas: BigInt(row.tip),
      maxFeePerBlobGas: BigInt(row.blob_fee),
    }
    const payer = address(dbHex(row.address))
    const signIntent = async () => {
      if (row.checkpoint_id) {
        const cp = signedCheckpoint.parse(row.statement)
        if (
          (await verifyCheckpoint(cp, this.manifest)) !==
          dbHex(row.checkpoint_id)
        )
          throw new Error('CHECKPOINT_ID_MISMATCH')
        return signCheckpointTransaction(cp, terms, payer, signDigest)
      }
      const context = {
        chainId: this.manifest.domain.chainId,
        registry: this.manifest.domain.verifyingContract,
        appId: this.manifest.appId,
      }
      const decoded = decodeCanonicalBatch(row.batch_bytes, {
        ...context,
        byteLength: row.batch_bytes.length,
        messageCount: row.message_count,
      })
      const checks = verificationPool
        ? await RecordVerificationPool.verify(
            verificationPool,
            context,
            decoded.records,
            this.manifest.policy,
          )
        : await Promise.all(
            decoded.records.map((record) =>
              verifyRecord(context, record, this.manifest.policy),
            ),
          )
      const records = checks.map((check) => {
        if (!check.valid) throw new Error('INVALID_STORED_EVENT')
        return check.event
      })
      const batch = registryBatch(context, records)
      if (batch.hash !== dbHex(row.batch_hash))
        throw new Error('BATCH_HASH_MISMATCH')
      let material: ReturnType<typeof createElectraSidecar> | undefined
      if (row.transport === 'BLOB') {
        try {
          material = createElectraSidecar(batch, 'electra')
        } catch (error) {
          // A prior signed generation keeps ownership of the nonce and funds.
          if (row.generation === 0)
            await cancelPrepared(this.db, this.contextId, lease, familyId)
          throw error
        }
      }
      if (
        material &&
        (!row.blob_versioned_hash ||
          dbHex(row.blob_versioned_hash) !== material.versionedHash)
      )
        throw new Error('SIDECAR_BATCH_MISMATCH')
      return signRegistryTransaction(
        batch,
        row.transport,
        material,
        terms,
        payer,
        signDigest,
      )
    }
    const signed = await signIntent()
    return inTransaction(this.db, async (c) => {
      await checkSigning(c)
      const result = await c.query(
        `UPDATE publisher.tx_attempts SET state='SIGNED',raw_transaction=$2,network_bytes=$3,tx_hash=$4,
        fence_at_write=$5,revision=revision+1 WHERE id=$1 AND state='PREPARED' AND revision=$6`,
        [
          row.id,
          dbBytes(signed.rawTransaction),
          dbBytes(signed.networkBytes),
          dbBytes(signed.hash),
          lease.token,
          row.revision,
        ],
      )
      if (!result.rowCount) throw new Error('ATTEMPT_STATE_CHANGED')
      if (row.transport === 'BLOB')
        await c.query(
          'INSERT INTO publisher.archive_jobs(content_id,context_id) SELECT batch_id,context_id FROM publisher.nonce_families WHERE id=$1 ON CONFLICT DO NOTHING',
          [row.family_id],
        )
      return signed.hash
    })
  }
}
