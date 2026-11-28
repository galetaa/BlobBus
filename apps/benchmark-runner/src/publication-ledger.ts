// These rows belong to the deterministic core simulation, which never replaces
// a nonce or republishes a reserved event. A retrying chain sender needs its
// own canonical occurrence accounting before producing the same view.
import { z } from 'zod'
import {
  BLOB_BYTES,
  BATCH_OVERHEAD_BYTES,
  MAX_BATCH_BYTES,
  encodedBatchSize,
} from '@blobbus/protocol'
import type { publicationService } from '@blobbus/config/benchmark-analysis'

const hash = z.string().regex(/^0x[0-9a-f]{64}$/)
const address = z.string().regex(/^0x[0-9a-f]{40}$/)
const nat = z.number().int().nonnegative()
const ids = z.array(hash).min(1).max(256)
const decision = z.object({
  batchHash: hash,
  eventIds: ids,
  bytes: nat.max(MAX_BATCH_BYTES),
  service: z
    .array(
      z.object({
        eventId: hash,
        producer: address,
        bytes: nat,
        source: z.enum(['EDF', 'DRR']),
        selectionMode: z
          .enum(['EDF', 'DRR_RESERVED', 'DRR_REMAINDER'])
          .optional(),
      }),
    )
    .max(256)
    .optional(),
})
const intent = z.object({
  nonce: nat,
  batchHash: hash,
  eventIds: ids,
  transport: z.enum(['CALLDATA', 'BLOB']),
})
const receipt = z.object({ nonce: nat })
export const observedEvent = z.object({
  id: hash,
  producer: address,
  serviceClass: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  cohort: z.enum(['warmup', 'steady']),
  payloadBytes: nat.max(8192),
  marginalBytes: nat,
  finalized: nat.nullable(),
})
type Service = z.infer<typeof publicationService>
type Family = {
  transport: 'BLOB' | 'CALLDATA'
  hash: string
  bytes: number
  records: number
  counted: number
  payload: number
  marginal: number
  rpc: boolean
  final: boolean
}
type Selection = {
  family: Family
  allocation?: NonNullable<z.infer<typeof decision>['service']>[number]
}
function totals(): Service['finalized']['BLOB'] {
  return {
    batches: 0,
    records: 0,
    encodedBytes: 0,
    payloadBytes: 0,
    minEncodedBytes: null,
    maxEncodedBytes: null,
  }
}
function group() {
  return { BLOB: totals(), CALLDATA: totals() }
}
function add(group: Service['finalized'], b: Family) {
  const t = group[b.transport]
  t.batches++
  t.records += b.records
  t.encodedBytes += b.bytes
  t.payloadBytes += b.payload
  t.minEncodedBytes = Math.min(t.minEncodedBytes ?? b.bytes, b.bytes)
  t.maxEncodedBytes = Math.max(t.maxEncodedBytes ?? b.bytes, b.bytes)
}
export class PublicationLedger {
  private last: z.infer<typeof decision> | undefined
  private readonly families = new Map<number, Family>()
  private readonly selected = new Map<string, Selection>()
  private readonly actors = new Map<string, Service['producers'][number]>()
  observe(kind: string, raw: unknown) {
    if (kind === 'DECISION') {
      this.last = decision.parse(raw)
      return
    }
    if (kind === 'PREPARED') {
      const tx = intent.parse(raw),
        d = this.last
      if (
        !d ||
        d.batchHash !== tx.batchHash ||
        this.families.has(tx.nonce) ||
        d.eventIds.length !== tx.eventIds.length ||
        (d.service && d.service.length !== tx.eventIds.length)
      )
        throw Error('Invalid selected batch')
      const family: Family = {
        transport: tx.transport,
        hash: tx.batchHash,
        bytes: d.bytes,
        records: tx.eventIds.length,
        counted: 0,
        payload: 0,
        marginal: 0,
        rpc: false,
        final: false,
      }
      this.families.set(tx.nonce, family)
      for (const [i, id] of tx.eventIds.entries()) {
        if (id !== d.eventIds[i] || this.selected.has(id))
          throw Error('Duplicate or mismatched selection')
        const allocation = d.service?.[i]
        if (allocation && allocation.eventId !== id)
          throw Error('Mismatched service ledger')
        this.selected.set(id, allocation ? { family, allocation } : { family })
      }
      this.last = undefined
      return
    }
    const { nonce } = receipt.parse(raw),
      family = this.families.get(nonce)
    if (!family) throw Error('Missing intent')
    if (kind === 'RPC_ACCEPTED') {
      if (
        family.rpc ||
        z.object({ batchHash: hash }).parse(raw).batchHash !== family.hash
      )
        throw Error('Invalid RPC receipt')
      family.rpc = true
    } else {
      if (!family.rpc || family.final) throw Error('Invalid finality')
      family.final = true
    }
  }
  event(e: z.infer<typeof observedEvent>) {
    let actor = this.actors.get(e.producer)
    if (!actor) {
      actor = {
        producer: e.producer,
        offered: 0,
        selected: 0,
        selectedBytes: 0,
        edfBytes: 0,
        drrBytes: 0,
        drrReservedBytes: 0,
        drrRemainderBytes: 0,
        drrUnclassifiedBytes: 0,
        selectedByClass: { urgent: 0, standard: 0, bulk: 0 },
        finalizedByClass: { urgent: 0, standard: 0, bulk: 0 },
        otherBytes: 0,
        finalized: 0,
        finalizedBytes: 0,
      }
      this.actors.set(e.producer, actor)
    }
    actor.offered++
    const selected = this.selected.get(e.id)
    if (!selected) {
      if (e.finalized !== null) throw Error('Final event without intent')
      return
    }
    this.selected.delete(e.id)
    const { family, allocation } = selected
    const bytes = encodedBatchSize([e.payloadBytes]) - BATCH_OVERHEAD_BYTES
    if (
      e.marginalBytes !== bytes ||
      family.final !== (e.finalized !== null) ||
      (allocation &&
        (allocation.bytes !== bytes || allocation.producer !== e.producer))
    )
      throw Error('Service evidence mismatch')
    family.counted++
    family.marginal += bytes
    family.payload += e.payloadBytes
    actor.selected++
    actor.selectedBytes += bytes
    const signedClass = ({ 1: 'urgent', 2: 'standard', 3: 'bulk' } as const)[
      e.serviceClass
    ]
    actor.selectedByClass[signedClass] += bytes
    if (
      allocation?.selectionMode &&
      (allocation.source === 'EDF') !== (allocation.selectionMode === 'EDF')
    )
      throw Error('Invalid scheduler mode')
    if (allocation?.source === 'EDF') actor.edfBytes += bytes
    else if (allocation?.source === 'DRR') {
      actor.drrBytes += bytes
      if (allocation.selectionMode === 'DRR_RESERVED')
        actor.drrReservedBytes += bytes
      else if (allocation.selectionMode === 'DRR_REMAINDER')
        actor.drrRemainderBytes += bytes
      else actor.drrUnclassifiedBytes += bytes
    } else actor.otherBytes += bytes
    if (family.final) {
      actor.finalized++
      actor.finalizedBytes += bytes
      actor.finalizedByClass[signedClass] += bytes
    }
  }
  finish(): Service {
    if (this.selected.size || this.last)
      throw Error('Incomplete batch evidence')
    const rpcAccepted = group(),
      finalized = group()
    for (const family of this.families.values()) {
      if (
        family.counted !== family.records ||
        family.marginal + BATCH_OVERHEAD_BYTES !== family.bytes
      )
        throw Error('Encoded batch mismatch')
      if (family.rpc) add(rpcAccepted, family)
      if (family.final) add(finalized, family)
    }
    return {
      layout: {
        abiCapacity: MAX_BATCH_BYTES,
        physicalBytes: BLOB_BYTES,
        frameBytes: 4,
        fieldPaddingBytes: BLOB_BYTES - MAX_BATCH_BYTES - 4,
      },
      rpcAccepted,
      finalized,
      producers: [...this.actors.values()].sort((a, b) =>
        a.producer.localeCompare(b.producer),
      ),
    }
  }
}
