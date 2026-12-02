import { z } from 'zod'
import { verifyEnvelope, type ApplicationManifest } from '@blobbus/config'
import { readBounded } from '@blobbus/config/files'
import { qualifiedSources } from '@blobbus/chain/sources'
import { estimateRegistryBatch, registryBatch } from '@blobbus/chain'
import { PublisherPolicyClient } from '@blobbus/sdk/publisher-policy'
import { ReaderEventClient, ReaderEventFailure } from '@blobbus/sdk/reader-event'
import { HttpNetworkAdapter, networkWait, type NetworkAdapter, type NetworkBaseline, type NetworkInspection } from './benchmark-network-adapter.js'
import { NetworkBenchmarkError, type NetworkEnvironment, type NetworkEventObservation, type NetworkReceipt, type NetworkWorkload } from './benchmark-network-config.js'

const hash = z.string().regex(/^0x[a-f0-9]{64}$/)
const quantity = z.string().regex(/^0x(?:0|[1-9a-f][a-f0-9]{0,63})$/)
const decimal = z.string().regex(/^(0|[1-9][0-9]{0,77})$/)
const header = z.object({ hash, parentHash: hash, number: quantity })
const checkpointHeader = z.strictObject({ hash, parentHash: hash, number: decimal })
const checkpointSchema = z.strictObject({
  version: z.literal('bb1-network-observation-cursor-v1'), domainSha256: z.string().regex(/^[a-f0-9]{64}$/),
  firstBlock: decimal, firstNonce: decimal, nextBlock: decimal,
  lastFinalized: z.strictObject({ number: decimal, hash }).nullable(), recent: z.array(checkpointHeader).max(4096),
})
export type ComparisonObservationCheckpoint = z.infer<typeof checkpointSchema>
export interface ComparisonPreparedEvent {
  eventId: string
  laneId: string | null
  sequence: string
  previousEventId: string
  valid: boolean
  authenticAuthorized: boolean
  reason: string | null
  upperEstimateWei: string
  possibleTransports: ('BLOB' | 'CALLDATA')[]
}
export interface ComparisonIncrementalSample {
  observations: NetworkEventObservation[]
  receiptsDelta: NetworkReceipt[]
  orphanedFromBlock: string | null
  finalizedThrough: { number: string; hash: string } | null
  checkpoint: ComparisonObservationCheckpoint
  reservedWei: string
  senderFinalizedDeltaWei: string
  pendingNonce: string
  latestNonce: string
  finalityAvailable: boolean
  contamination: boolean
  scanCaughtUp: boolean
}
const hex = (n: bigint) => '0x' + n.toString(16)
function fail(code: string): never { throw new NetworkBenchmarkError(503, code) }
const beaconBlock = z.object({ version: z.literal('electra'), execution_optimistic: z.literal(false),
  data: z.object({ message: z.object({ body: z.object({ execution_payload: z.object({ block_number: decimal, block_hash: hash }) }) }) }) })

// This adapter is reachable only from the explicit private comparison CLI. It
// delegates admission/signature/estimation to the production adapter, and emits
// bounded observation deltas. The journal applies a delta and its cursor in one
// transaction; a crash before commit simply repeats read-only observations.
export class IncrementalNetworkComparisonAdapter implements NetworkAdapter {
  private readonly ordinary: HttpNetworkAdapter
  private readonly source: ReturnType<typeof qualifiedSources>
  private readonly control: PublisherPolicyClient
  private readonly reader: ReaderEventClient
  constructor(private readonly environment: NetworkEnvironment, private readonly manifest: ApplicationManifest,
    private readonly research: { scenario: string; preset?: string }, private readonly blocksPerPoll = 32) {
    if (environment.source !== 'LOCAL_EL_CL' || manifest.domain.chainId === 1n || !Number.isInteger(blocksPerPoll) || blocksPerPoll < 1 || blocksPerPoll > 128)
      fail('NETWORK_PRIVATE_COMPARISON_REQUIRED')
    this.ordinary = new HttpNetworkAdapter(environment, manifest, research)
    const vars: Record<string, string> = { BB_DEPLOYMENT_MANIFEST_FILE: environment.deploymentManifestFile,
      BB_DEPLOYMENT_MANIFEST_SHA256: environment.deploymentManifestSha256, BB_EL_URL_FILE: environment.elUrlFile,
      BB_CL_URL_FILE: environment.clUrlFile, BB_RPC_SOURCE_ID: environment.rpcSourceId }
    this.source = qualifiedSources(manifest, name => vars[name] ?? '')
    const secret = (path: string) => readBounded(path, 8192).toString('utf8').trim()
    this.control = new PublisherPolicyClient(environment.publisherOrigin, secret(environment.publisherControlCredentialFile), manifest.appId)
    this.reader = new ReaderEventClient(environment.readerOrigin, secret(environment.readerCredentialFile), manifest)
  }
  inspect(session: string, signal?: AbortSignal) { return this.ordinary.inspect(session, signal) }
  estimate(workload: NetworkWorkload, inspection: NetworkInspection, signal?: AbortSignal) { return this.ordinary.estimate(workload, inspection, signal) }
  async prepareEvent(envelope: NetworkWorkload['events'][number]['envelope'], inspection: NetworkInspection,
    signal?: AbortSignal): Promise<ComparisonPreparedEvent> {
    signal?.throwIfAborted()
    const v = await verifyEnvelope(envelope, this.manifest)
    if (!v.valid) {
      if (!/^W6-duplicates-(1|10)$/.test(this.research.scenario) || v.reason !== 'INVALID_SIGNATURE' || v.authenticAuthorized) fail('NETWORK_WORKLOAD_INVALID')
      return { eventId: v.eventId, laneId: null, sequence: envelope.sequence, previousEventId: envelope.previousEventId,
        valid: false, authenticAuthorized: false, reason: v.reason, upperEstimateWei: '0', possibleTransports: [] }
    }
    const batch = registryBatch({ chainId: this.manifest.domain.chainId, registry: this.manifest.domain.verifyingContract, appId: this.manifest.appId }, [v.event])
    const money = inspection.budget.limits
    const estimate = await estimateRegistryBatch((method, params) => this.rpc(method, params, signal), batch, undefined,
      inspection.budget.payer as Parameters<typeof estimateRegistryBatch>[3], {
        maxFeePerGas: BigInt(money.maxFeePerGas), maxPriorityFeePerGas: BigInt(money.maxPriorityFeePerGas),
        maxFeePerBlobGas: BigInt(money.maxFeePerBlobGas), maxGasLimit: BigInt(money.maxGasLimit), gasMarginBps: 12000n,
      }, { totalBudget: BigInt(money.totalBudgetWei), finalizedDebits: BigInt(inspection.budget.finalizedWei),
        activeUpperReservations: BigInt(inspection.budget.reservedWei), runRemaining: BigInt(inspection.budget.remainingWei) })
    const required = ['calldata_immediate_v1', 'calldata_batched_v1'].includes(this.research.preset ?? '') ? 'CALLDATA'
      : ['blob_full_timeout_v1', 'bam_like_v1'].includes(this.research.preset ?? '') ? 'BLOB' : null
    const possible = [estimate.prices.calldata, estimate.prices.blob].filter(p => p.feasible).filter(p => !required || p.transport === required)
    if (!possible.length) fail('NETWORK_TRANSPORT_INFEASIBLE')
    return { eventId: v.event.eventId, laneId: v.event.laneId, sequence: envelope.sequence, previousEventId: envelope.previousEventId,
      valid: true, authenticAuthorized: true, reason: null,
      upperEstimateWei: String(possible.reduce((n, p) => p.upperWei > n ? p.upperWei : n, 0n)), possibleTransports: possible.map(p => p.transport) }
  }
  isKnown(eventId: string, signal?: AbortSignal) { return this.ordinary.isKnown(eventId, signal) }
  submit(envelope: NetworkWorkload['events'][number]['envelope'], signal?: AbortSignal) { return this.ordinary.submit(envelope, signal) }
  admission(eventId: string, signal?: AbortSignal) { return this.ordinary.admission(eventId, signal) }
  assertResearchAdmission(session: string, baseline: NetworkBaseline, signal?: AbortSignal) { return this.ordinary.assertResearchAdmission(session, baseline, signal) }
  // Ordinary callers must not accidentally use this adapter's bounded deltas as
  // a complete historical snapshot. The private worker calls observeIncremental.
  async observe(): Promise<never> { throw new NetworkBenchmarkError(422, 'NETWORK_INCREMENTAL_OBSERVATION_REQUIRED') }
  private rpc(method: string, params: unknown[], signal?: AbortSignal) { return networkWait(() => this.source.rpc(method, params), signal) }
  private beacon(path: string, signal?: AbortSignal) { return networkWait(() => this.source.beacon(path), signal) }

  async observeIncremental(session: string, baseline: NetworkBaseline, ids: string[], previous: ComparisonObservationCheckpoint | null,
    signal?: AbortSignal): Promise<ComparisonIncrementalSample> {
    if (ids.length > 256 || new Set(ids).size !== ids.length || ids.some(id => !hash.safeParse(id).success)) fail('NETWORK_OBSERVATION_PAGE_INVALID')
    await networkWait(() => this.source.checkDeployment(), signal)
    const checkpoint = previous ? checkpointSchema.parse(structuredClone(previous)) : checkpointSchema.parse({
      version: 'bb1-network-observation-cursor-v1', domainSha256: this.manifest.digest,
      firstBlock: baseline.firstBlock, firstNonce: baseline.firstNonce, nextBlock: baseline.firstBlock, lastFinalized: null, recent: [],
    })
    if (checkpoint.domainSha256 !== this.manifest.digest || checkpoint.firstBlock !== baseline.firstBlock || checkpoint.firstNonce !== baseline.firstNonce ||
      BigInt(checkpoint.nextBlock) < BigInt(baseline.firstBlock)) fail('NETWORK_OBSERVATION_CURSOR_MISMATCH')
    for (let i = 1; i < checkpoint.recent.length; i++) {
      const old = checkpoint.recent[i - 1]!, next = checkpoint.recent[i]!
      if (BigInt(next.number) !== BigInt(old.number) + 1n || next.parentHash !== old.hash) fail('NETWORK_OBSERVATION_CURSOR_MISMATCH')
    }
    if (checkpoint.recent.length && BigInt(checkpoint.recent.at(-1)!.number) + 1n !== BigInt(checkpoint.nextBlock)) fail('NETWORK_OBSERVATION_CURSOR_MISMATCH')
    const head = header.parse(await this.rpc('eth_getBlockByNumber', ['latest', false], signal))
    if (BigInt(head.number) < BigInt(baseline.firstBlock) || BigInt(head.number) - BigInt(baseline.firstBlock) > BigInt(this.environment.maxScanBlocks)) fail('NETWORK_OBSERVATION_LIMIT')
    let final: { number: string; hash: string } | null = null
    try {
      const cl = beaconBlock.parse(await this.beacon('/eth/v2/beacon/blocks/finalized', signal)).data.message.body.execution_payload
      const el = header.parse(await this.rpc('eth_getBlockByNumber', ['finalized', false], signal))
      const canonical = header.parse(await this.rpc('eth_getBlockByNumber', [hex(BigInt(cl.block_number)), false], signal))
      if (BigInt(canonical.number) !== BigInt(cl.block_number) || canonical.hash !== cl.block_hash) fail('NETWORK_FINALITY_MISMATCH')
      // EL and CL reads can straddle a finality advance. Do not commit an
      // unagreed anchor, but do not mistake unequal heights for a finalized
      // hash conflict either. The next poll repeats the exact agreement check.
      if (BigInt(el.number) !== BigInt(cl.block_number) || BigInt(el.number) > BigInt(head.number)) fail('NETWORK_HEAD_CHANGED')
      if (el.hash !== cl.block_hash) fail('NETWORK_FINALITY_MISMATCH')
      final = { number: String(BigInt(el.number)), hash: el.hash }
    } catch (error) {
      if (error instanceof NetworkBenchmarkError) throw error
      // Network unavailability cannot invent or advance a finality anchor.
    }
    if (checkpoint.lastFinalized) {
      const old = header.parse(await this.rpc('eth_getBlockByNumber', [hex(BigInt(checkpoint.lastFinalized.number)), false], signal))
      if (old.hash !== checkpoint.lastFinalized.hash || final && BigInt(final.number) < BigInt(checkpoint.lastFinalized.number)) fail('NETWORK_FINALITY_MISMATCH')
    }
    let orphanedFromBlock: string | null = null
    // Usually one canonical lookup confirms the old tip. Only a reorg walks
    // backward, bounded by the retained nonfinal branch and never across a
    // previously confirmed EL+CL finalized anchor.
    for (let i = checkpoint.recent.length - 1; i >= 0; i--) {
      const old = checkpoint.recent[i]!
      let same = false
      if (BigInt(old.number) <= BigInt(head.number)) {
        const current = header.parse(await this.rpc('eth_getBlockByNumber', [hex(BigInt(old.number)), false], signal))
        same = current.hash === old.hash
      }
      if (same) break
      if (checkpoint.lastFinalized && BigInt(old.number) <= BigInt(checkpoint.lastFinalized.number)) fail('NETWORK_FINALITY_MISMATCH')
      orphanedFromBlock = old.number
      checkpoint.nextBlock = old.number
      checkpoint.recent.pop()
    }
    const receiptSchema = z.object({ transactionHash: hash, blockHash: hash, blockNumber: quantity,
      status: z.enum(['0x0', '0x1']), gasUsed: quantity, effectiveGasPrice: quantity, blobGasUsed: quantity.optional(), blobGasPrice: quantity.optional() })
    const txSchema = z.object({ hash, from: z.string(), to: z.string().nullable(), nonce: quantity, type: quantity })
    const receiptsDelta: NetworkReceipt[] = []
    const finalizedNumber = final ? BigInt(final.number) : checkpoint.lastFinalized ? BigInt(checkpoint.lastFinalized.number) : null
    const changedBranch = (number: bigint): never => fail(finalizedNumber !== null && number <= finalizedNumber
      ? 'NETWORK_FINALITY_MISMATCH' : 'NETWORK_HEAD_CHANGED')
    let contamination = false, scanned = 0
    for (let number = BigInt(checkpoint.nextBlock); number <= BigInt(head.number) && scanned < this.blocksPerPoll; number++, scanned++) {
      signal?.throwIfAborted()
      const b = header.extend({ transactions: z.array(txSchema).max(2000) }).parse(await this.rpc('eth_getBlockByNumber', [hex(number), true], signal))
      const old = checkpoint.recent.at(-1)
      if (BigInt(b.number) !== number) fail('NETWORK_RPC_CONTRADICTION')
      if (old && b.parentHash !== old.hash) changedBranch(number - 1n)
      for (const tx of b.transactions) {
        signal?.throwIfAborted()
        if (tx.from.toLowerCase() !== this.environment.payer || BigInt(tx.nonce) < BigInt(baseline.firstNonce)) continue
        if (tx.to?.toLowerCase() !== this.manifest.domain.verifyingContract || !['0x2', '0x3'].includes(tx.type)) contamination = true
        const rawReceipt = await this.rpc('eth_getTransactionReceipt', [tx.hash], signal)
        if (rawReceipt === null) fail(finalizedNumber !== null && number <= finalizedNumber ? 'NETWORK_SOURCE_UNAVAILABLE' : 'NETWORK_HEAD_CHANGED')
        const receipt = receiptSchema.parse(rawReceipt)
        if (receipt.transactionHash !== tx.hash) fail('NETWORK_RPC_CONTRADICTION')
        // A legitimate nonfinal reorg may happen between fetching the full
        // block and its receipt. Discard this whole delta and retry from the
        // durable cursor; only a contradiction across finality is terminal.
        if (receipt.blockHash !== b.hash || BigInt(receipt.blockNumber) !== number) changedBranch(number)
        const gas = BigInt(receipt.gasUsed), price = BigInt(receipt.effectiveGasPrice), blobGas = BigInt(receipt.blobGasUsed ?? '0x0'), blobPrice = BigInt(receipt.blobGasPrice ?? '0x0')
        if (tx.type === '0x3' && (blobGas !== 131072n || receipt.blobGasPrice === undefined) || tx.type !== '0x3' && (blobGas !== 0n || blobPrice !== 0n)) fail('NETWORK_RPC_CONTRADICTION')
        receiptsDelta.push({ transactionHash: tx.hash, blockHash: b.hash, blockNumber: String(number), success: receipt.status === '0x1',
          transport: tx.type === '0x3' ? 'BLOB' : 'CALLDATA', gasUsed: String(gas), effectiveGasPrice: String(price),
          blobGasUsed: String(blobGas), blobGasPrice: String(blobPrice), actualWei: String(gas * price + blobGas * blobPrice),
          state: final && number <= BigInt(final.number) ? 'FINALIZED' : 'PROVISIONAL' })
      }
      checkpoint.recent.push({ hash: b.hash, parentHash: b.parentHash, number: String(number) })
      checkpoint.nextBlock = String(number + 1n)
    }
    if (final) {
      checkpoint.lastFinalized = final
      // Keep the finalized boundary itself to validate the first new child.
      checkpoint.recent = checkpoint.recent.filter(b => BigInt(b.number) >= BigInt(final.number))
    }
    if (checkpoint.recent.length > this.environment.maxScanBlocks || checkpoint.recent.length > 4096) fail('NETWORK_NONFINAL_OBSERVATION_LIMIT')
    const observations = new Array<NetworkEventObservation>(ids.length)
    const observedFinalReceipts = new Map<string, Promise<boolean>>()
    let nextObservation = 0, pageFailed = false
    const readObservation = async (eventId: string): Promise<NetworkEventObservation> => {
      signal?.throwIfAborted()
      try {
        const event = await networkWait(() => this.reader.get(eventId), signal)
        if (event.occurrencesTruncated) fail('NETWORK_OBSERVATION_LIMIT')
        const occurrences = event.occurrences.filter(o => o.chainState !== 'ORPHANED' && o.publisher === this.environment.payer)
        let finalized = false
        for (const occurrence of occurrences) {
          if (!final || occurrence.chainState !== 'FINALIZED' || occurrence.availability !== 'AVAILABLE') continue
          const key = occurrence.transactionHash + '/' + occurrence.blockHash
          let paidFinal = observedFinalReceipts.get(key)
          if (!paidFinal) {
            const anchor = final
            paidFinal = (async () => {
              const receipt = receiptSchema.parse(await this.rpc('eth_getTransactionReceipt', [occurrence.transactionHash], signal))
              const canonical = header.parse(await this.rpc('eth_getBlockByNumber', [receipt.blockNumber, false], signal))
              return receipt.transactionHash === occurrence.transactionHash && receipt.blockHash === occurrence.blockHash &&
                receipt.blockHash === canonical.hash && receipt.blockNumber === canonical.number && receipt.status === '0x1' && BigInt(receipt.blockNumber) <= BigInt(anchor.number)
            })()
            observedFinalReceipts.set(key, paidFinal)
          }
          if (await paidFinal) finalized = true
        }
        return { eventId, found: true, verified: event.verification === 'VALID' && event.authorizationResult === 'AUTHORIZED' && event.schemaResult === 'VALID',
          available: occurrences.some(o => o.availability === 'AVAILABLE'), finalized,
          included: occurrences.length > 0, transactionHashes: [...new Set(occurrences.map(o => o.transactionHash))] }
      } catch (error) {
        if (!(error instanceof ReaderEventFailure && error.status === 404)) throw error
        return { eventId, found: false, verified: false, available: false, finalized: false, included: false, transactionHashes: [] }
      }
    }
    // Bounded independent reads retain input order and share each receipt proof.
    // No queued work starts after cancellation, and a failed page is never
    // committed with a later cursor by the caller.
    await Promise.all(Array.from({ length: Math.min(8, ids.length) }, async () => {
      for (;;) {
        signal?.throwIfAborted()
        if (pageFailed) return
        const index = nextObservation++
        if (index >= ids.length) return
        try { observations[index] = await readObservation(ids[index]!) }
        catch (error) { pageFailed = true; throw error }
      }
    }))
    const [money, latest, pending] = await Promise.all([
      networkWait(() => this.control.senderBudget(session), signal),
      this.rpc('eth_getTransactionCount', [this.environment.payer, 'latest'], signal).then(v => quantity.parse(v)),
      this.rpc('eth_getTransactionCount', [this.environment.payer, 'pending'], signal).then(v => quantity.parse(v)),
    ])
    const budget = money.budget
    if (!budget || budget.payer !== this.environment.payer || BigInt(budget.finalizedWei) < BigInt(baseline.finalizedWei) || BigInt(latest) > BigInt(pending)) fail('NETWORK_BUDGET_LEDGER_MISMATCH')
    const stable = header.parse(await this.rpc('eth_getBlockByNumber', [head.number, false], signal))
    if (stable.hash !== head.hash) fail('NETWORK_HEAD_CHANGED')
    return { observations, receiptsDelta, orphanedFromBlock, finalizedThrough: final, checkpoint: checkpointSchema.parse(checkpoint),
      reservedWei: budget.reservedWei, senderFinalizedDeltaWei: String(BigInt(budget.finalizedWei) - BigInt(baseline.finalizedWei)),
      pendingNonce: String(BigInt(pending)), latestNonce: String(BigInt(latest)), finalityAvailable: !!final, contamination,
      scanCaughtUp: BigInt(checkpoint.nextBlock) > BigInt(head.number) }
  }
}
