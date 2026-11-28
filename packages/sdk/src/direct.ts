import { z } from 'zod'
import {
  publishEventSchema,
  sha256Hex,
  verifyEnvelope,
  type ApplicationManifest,
} from '@blobbus/config'
import {
  MAX_RECORDS,
  bytes32,
  uint256,
  type Bytes32,
  type Signature65,
  type VerifiedRecord,
} from '@blobbus/protocol'
import {
  accountNonces,
  createElectraSidecar,
  estimateRegistryBatch,
  observeFamily,
  quoteIsFresh,
  registryBatch,
  signRegistryTransaction,
  type CallRpc,
  type EstimationPolicy,
} from '@blobbus/chain'
import {
  DirectJournal,
  encodeAudit,
  type DirectFamily,
} from './direct-journal.js'
import { SubmissionFailure, type PublisherClient } from './index.js'
import { ReaderEventFailure, type ReaderEventClient } from './reader-event.js'
export {
  DirectJournal,
  provisionDirect,
  type DirectContext,
} from './direct-journal.js'

const reason = z.enum(['PUBLISHER_UNAVAILABLE', 'DISPATCH_DELAY'])
export const directPolicy = z.strictObject({
  version: z.literal(1),
  automatic: z.boolean().default(false),
  allowedReasons: z.array(reason).min(1).max(2),
  minWaitMs: z.number().int().nonnegative().max(2147483647),
  maxTxWei: z.string().transform(uint256),
  allowPaidDuplicate: z.boolean(),
  requiredTransport: z.enum(['BLOB', 'CALLDATA']).optional(),
})
const request = z.strictObject({
  operationId: z.uuid(),
  mode: z.enum(['MANUAL', 'AUTOMATIC']),
  reason,
  events: z.array(publishEventSchema).min(1).max(MAX_RECORDS),
})
interface DirectNetwork {
  checkDeployment: () => Promise<void>
  rpc: CallRpc
  fees: EstimationPolicy
  sign: (digest: Bytes32) => Promise<Signature65>
}
const safeView = (f: DirectFamily) => ({
  familyId: f.id,
  state: f.state,
  transport: f.transport,
  batchHash: f.batch_hash,
  nonce: f.nonce,
  upperWei: f.upper_wei,
  actualWei: f.actual_wei,
  finalized: f.state.startsWith('FINAL_'),
})
export class DirectPublisher {
  constructor(
    readonly journal: DirectJournal,
    private readonly manifest: ApplicationManifest,
    private readonly network: DirectNetwork,
    private readonly publisher: Pick<PublisherClient, 'getStatus'>,
    private readonly reader: Pick<ReaderEventClient, 'get'>,
    private readonly now = Date.now,
  ) {
    const a = journal.account()
    if (
      BigInt(a.chain_id) !== manifest.domain.chainId ||
      a.registry !== manifest.domain.verifyingContract ||
      a.app_id !== manifest.appId
    )
      throw new Error('DIRECT_CONTEXT_MISMATCH')
  }
  private async verified(events: readonly unknown[]) {
    const records: VerifiedRecord[] = []
    const payer = this.journal.account().payer
    for (const e of events) {
      const r = await verifyEnvelope(e, this.manifest)
      if (!r.valid) throw new Error(r.reason)
      if (r.event.record.producer.toLowerCase() === payer)
        throw new Error('DIRECT_SIGNER_NOT_SEPARATE')
      records.push(r.event)
    }
    return { records, batch: registryBatch(records[0]!.context, records) }
  }
  private async readEvent(id: string) {
    try {
      return { kind: 'FOUND', view: await this.reader.get(id) } as const
    } catch (e) {
      if (
        e instanceof ReaderEventFailure &&
        e.code === 'READER_EVENT_NOT_FOUND'
      )
        return { kind: 'MISSING' } as const
      if (e instanceof ReaderEventFailure && e.code === 'READER_UNAVAILABLE')
        return { kind: 'UNKNOWN' } as const
      throw e
    }
  }
  private async admission(id: string) {
    try {
      return {
        kind: 'FOUND',
        view: await this.publisher.getStatus(id),
      } as const
    } catch (e) {
      if (
        e instanceof SubmissionFailure &&
        ['EVENT_NOT_FOUND', 'NOT_FOUND'].includes(e.code)
      )
        return { kind: 'MISSING' } as const
      if (e instanceof SubmissionFailure && e.retryable)
        return { kind: 'UNKNOWN' } as const
      throw e
    }
  }
  async prepare(input: unknown, policyInput: unknown) {
    const req = request.parse(input),
      policy = directPolicy.parse(policyInput),
      id = req.operationId
    if (
      !policy.allowedReasons.includes(req.reason) ||
      (req.mode === 'AUTOMATIC' && !policy.automatic)
    )
      throw new Error('DIRECT_POLICY_DENIED')
    const digest = sha256Hex(
      Buffer.from(encodeAudit([this.manifest.digest, req, policy])),
    )
    if (this.journal.existing(id, digest))
      return safeView(this.journal.family(id))
    const { records, batch } = await this.verified(req.events)
    const start = this.journal.firstSeen(id, digest, this.now())
    if (this.now() - start < policy.minWaitMs)
      throw new Error('DIRECT_WAIT_THRESHOLD')
    const heads = new Map<string, VerifiedRecord>()
    const probes = []
    for (const e of records) {
      const parent = heads.get(e.laneId)
      if (parent) {
        if (
          parent.record.sequence + 1n !== e.record.sequence ||
          parent.eventId !== e.record.previousEventId
        )
          throw new Error('PREFIX_BLOCKED')
      } else if (
        e.record.sequence > 1n &&
        !this.journal.recognized(
          e.laneId,
          e.record.sequence - 1n,
          e.record.previousEventId,
        )
      ) {
        const r = await this.readEvent(e.record.previousEventId)
        if (
          r.kind !== 'FOUND' ||
          r.view.laneId !== e.laneId ||
          BigInt(r.view.metadata.sequence) !== e.record.sequence - 1n ||
          r.view.verification !== 'VALID' ||
          !r.view.occurrences.some(
            (o) =>
              o.chainState === 'FINALIZED' && o.availability === 'AVAILABLE',
          )
        )
          throw new Error('PREFIX_BLOCKED')
      }
      heads.set(e.laneId, e)
      const [pub, read] = await Promise.all([
        this.admission(e.eventId),
        this.readEvent(e.eventId),
      ])
      if (
        pub.kind === 'FOUND' &&
        (pub.view.conflictId ||
          pub.view.verification === 'CONFLICT' ||
          pub.view.verification === 'INVALID')
      )
        throw new Error('DIRECT_EVENT_BLOCKED')
      if (read.kind === 'FOUND') {
        if (
          read.view.verification === 'CONFLICT' ||
          read.view.verification === 'INVALID'
        )
          throw new Error('DIRECT_EVENT_BLOCKED')
        if (
          read.view.verification === 'VALID' &&
          read.view.occurrences.some(
            (o) =>
              o.chainState === 'FINALIZED' && o.availability === 'AVAILABLE',
          )
        )
          throw new Error('ALREADY_FULFILLED')
      }
      if (
        req.mode === 'AUTOMATIC' &&
        ((req.reason === 'PUBLISHER_UNAVAILABLE' && pub.kind !== 'UNKNOWN') ||
          (req.reason === 'DISPATCH_DELAY' &&
            (pub.kind !== 'FOUND' || !pub.view.deadlineExceeded)))
      )
        throw new Error('DIRECT_REASON_UNCONFIRMED')
      if (
        !policy.allowPaidDuplicate &&
        (pub.kind !== 'MISSING' || read.kind !== 'MISSING')
      )
        throw new Error('PAID_DUPLICATE_NOT_ALLOWED')
      probes.push({
        eventId: e.eventId,
        publisher: pub.kind,
        reader: read.kind,
      })
    }
    const a = this.journal.account()
    if (a.halt) throw new Error(a.halt)
    await this.network.checkDeployment()
    for (const familyId of this.journal.openFamilies())
      await this.reconcile(familyId)
    const funds = this.journal.account()
    const est = await estimateRegistryBatch(
      this.network.rpc,
      batch,
      createElectraSidecar(batch, 'electra'),
      a.payer,
      this.network.fees,
      {
        totalBudget: BigInt(a.total_wei),
        finalizedDebits: BigInt(funds.finalized_wei),
        activeUpperReservations: BigInt(funds.reserved_wei),
        runRemaining: BigInt(policy.maxTxWei),
      },
      policy.requiredTransport,
    )
    if (!est.prices.selected) throw new Error('TRANSPORT_INFEASIBLE')
    const selected = est.prices.selected,
      gas = selected.transport === 'BLOB' ? est.blob : est.calldata
    if (!gas) throw new Error('TRANSPORT_INFEASIBLE')
    const nonces = await accountNonces(this.network.rpc, a.payer)
    if (!(await quoteIsFresh(this.network.rpc, est.head)))
      throw new Error('STALE_QUOTE')
    this.journal.reserve(
      {
        id,
        digest,
        batchHash: batch.hash,
        envelopes: encodeAudit(req.events),
        transport: selected.transport,
        upper: selected.upperWei,
        perTxCap: BigInt(policy.maxTxWei),
        records,
        terms: {
          gasLimit: gas.gasLimit,
          maxFeePerGas: est.quote.maxFeePerGas,
          maxFeePerBlobGas:
            selected.transport === 'BLOB' ? est.quote.maxFeePerBlobGas : 0n,
          maxPriorityFeePerGas: this.network.fees.maxPriorityFeePerGas,
        },
        decision: {
          probes,
          mode: req.mode,
          reason: req.reason,
          policy,
          estimate: est,
          startedAtMs: start,
        },
        nowMs: this.now(),
      },
      nonces,
      est.balance,
    )
    return safeView(this.journal.family(id))
  }
  async reconcile(id: string) {
    const f = this.journal.family(id),
      a = this.journal.account()
    await this.network.checkDeployment()
    const generations = this.journal
      .attempts(id)
      .filter((g) => g.tx_hash !== null)
      .map((g) => ({
        id: String(g.generation),
        hash: g.tx_hash!,
        maxFee: BigInt(g.max_fee),
        blobFee: BigInt(g.blob_fee),
      }))
    try {
      const evidence = await observeFamily(
        this.network.rpc,
        {
          chain: BigInt(a.chain_id),
          registry: a.registry,
          payer: a.payer,
          nonce: BigInt(f.nonce),
          gasLimit: BigInt(f.gas_limit),
          blob: f.transport === 'BLOB',
        },
        generations,
        f.canonical_block && f.canonical_height !== null
          ? {
              number: BigInt(f.canonical_height),
              hash: f.canonical_block,
              finalized: f.state.startsWith('FINAL_'),
            }
          : undefined,
      )
      this.journal.observe(f, evidence)
    } catch (e) {
      if (e instanceof Error && e.message === 'FINALIZED_HISTORY_CONFLICT')
        this.journal.halt(e.message)
      throw e
    }
    return safeView(this.journal.family(id))
  }
  async replaceFees(id: string, expectedHash: string, input: unknown) {
    const fees = z
      .strictObject({
        maxFee: z.string().transform(uint256),
        tip: z.string().transform(uint256),
        blobFee: z.string().transform(uint256),
      })
      .parse(input)
    await this.reconcile(id)
    const f = this.journal.family(id),
      a = this.journal.account()
    const raw = await this.network.rpc('eth_getBalance', [a.payer, 'latest'])
    const balance = BigInt(
      z
        .string()
        .regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/)
        .parse(raw),
    )
    this.journal.replace(
      f,
      bytes32(expectedHash),
      {
        maxFee: BigInt(fees.maxFee),
        tip: BigInt(fees.tip),
        blobFee: BigInt(fees.blobFee),
      },
      balance,
    )
    return safeView(this.journal.family(id))
  }
  async submitPrepared(id: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    await this.reconcile(id)
    let f = this.journal.family(id)
    const a = this.journal.account()
    if (a.halt) throw new Error(a.halt)
    if (!['PREPARED', 'SIGNED', 'UNKNOWN'].includes(f.state)) return safeView(f)
    let g = this.journal.attempts(id).at(-1)!
    if (!g.tx_hash) {
      const { batch } = await this.verified(
        z
          .array(publishEventSchema)
          .min(1)
          .max(MAX_RECORDS)
          .parse(JSON.parse(f.envelopes)),
      )
      if (batch.hash !== f.batch_hash) throw new Error('DIRECT_INTENT_MISMATCH')
      const material =
        f.transport === 'BLOB'
          ? createElectraSidecar(batch, 'electra')
          : undefined
      signal?.throwIfAborted()
      const signed = await signRegistryTransaction(
        batch,
        f.transport,
        material,
        {
          nonce: BigInt(f.nonce),
          gasLimit: BigInt(f.gas_limit),
          maxPriorityFeePerGas: BigInt(g.tip),
          maxFeePerGas: BigInt(g.max_fee),
          maxFeePerBlobGas: BigInt(g.blob_fee),
        },
        a.payer,
        this.network.sign,
      )
      this.journal.signed(f, g.generation, signed)
      f = this.journal.family(id)
      g = this.journal.attempts(id).at(-1)!
    }
    if (!g.network_bytes || !g.tx_hash)
      throw new Error('DIRECT_SIGNATURE_MISSING')
    if (sha256Hex(g.network_bytes) !== g.network_sha256)
      throw new Error('DIRECT_BYTES_MISMATCH')
    signal?.throwIfAborted()
    this.journal.beginSend(f, g.generation, this.now())
    let accepted = false
    try {
      accepted =
        bytes32(
          await this.network.rpc('eth_sendRawTransaction', [
            '0x' + Buffer.from(g.network_bytes).toString('hex'),
          ]),
        ) === g.tx_hash
    } catch {
      /* A failed response leaves the durable outcome unknown. */
    }
    this.journal.endSend(id, g.generation, f.revision + 1, accepted, this.now())
    return safeView(this.journal.family(id))
  }
}
