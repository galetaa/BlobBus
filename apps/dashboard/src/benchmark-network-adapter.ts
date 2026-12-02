import { z } from 'zod'
import { readBounded } from '@blobbus/config/files'
import { verifyEnvelope, type ApplicationManifest } from '@blobbus/config'
import { qualifiedSources } from '@blobbus/chain/sources'
import { estimateRegistryBatch, registryBatch } from '@blobbus/chain'
import { PublisherClient, SubmissionFailure } from '@blobbus/sdk'
import { PublisherPolicyClient } from '@blobbus/sdk/publisher-policy'
import { ReaderEventClient, ReaderEventFailure } from '@blobbus/sdk/reader-event'
import { type senderBudgetView, type runtimeDetails, type activePolicyView } from '@blobbus/config/policy-view'
import {
  NetworkBenchmarkError,
  researchNetworkWorkload,
  type NetworkEnvironment,
  type NetworkWorkload,
  type NetworkReceipt,
  type NetworkEventObservation,
} from './benchmark-network-config.js'

const hash = z.string().regex(/^0x[a-f0-9]{64}$/)
const quantity = z.string().regex(/^0x(?:0|[1-9a-f][a-f0-9]{0,63})$/)
const decimal = z.string().regex(/^(0|[1-9][0-9]{0,77})$/)
const block = z.object({ hash, number: quantity })
const beaconBlock = z.object({
  version: z.literal('electra'),
  execution_optimistic: z.literal(false),
  data: z.object({ message: z.object({ slot: decimal, body: z.object({ execution_payload: z.object({ block_number: decimal, block_hash: hash }) }) }) }),
})
type Budget = NonNullable<z.infer<typeof senderBudgetView>>
export interface NetworkInspection {
  genesisHash: string
  headNumber: string
  headHash: string
  nonce: string
  latestNonce: string
  budget: Budget
  runtime: z.infer<typeof runtimeDetails>
  policy: z.infer<typeof activePolicyView>
}
export interface NetworkBaseline {
  firstBlock: string
  firstNonce: string
  finalizedWei: string
  ceilingWei: string
}
export interface NetworkSample {
  observations: NetworkEventObservation[]
  receipts: NetworkReceipt[]
  reservedWei: string
  senderFinalizedDeltaWei: string
  pendingNonce: string
  latestNonce: string
  finalityAvailable: boolean
  contamination: boolean
}
export interface NetworkAdapter {
  assertResearchAdmission?(session: string, baseline: NetworkBaseline, signal?: AbortSignal): Promise<void>
  inspect(session: string, signal?: AbortSignal): Promise<NetworkInspection>
  estimate(workload: NetworkWorkload, inspection: NetworkInspection, signal?: AbortSignal): Promise<{
    eventIds: string[]; upperEstimateWei: string; possibleTransports: ('BLOB' | 'CALLDATA')[]
  }>
  isKnown(eventId: string, signal?: AbortSignal): Promise<boolean>
  submit(envelope: NetworkWorkload['events'][number]['envelope'], signal?: AbortSignal): Promise<{ result: 'ACCEPTED' | 'DUPLICATE'; acceptedAt: string }>
  admission(eventId: string, signal?: AbortSignal): Promise<boolean>
  observe(session: string, baseline: NetworkBaseline, ids: string[], previous: NetworkReceipt[], signal?: AbortSignal): Promise<NetworkSample>
}

// Existing SDK/source requests retain their own ten-second transport timeout.
// Abort promptly releases this caller; it also prevents issuing the next bounded
// request. Read-only requests already in flight remain owned by their timeout.
export async function networkWait<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted()
  if (!signal) return work()
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) { signal.removeEventListener('abort', abort); reject(signal.reason); return }
    Promise.resolve().then(() => { signal.throwIfAborted(); return work() })
      .then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export function safeNetworkCode(error: unknown): string {
  if (error instanceof NetworkBenchmarkError) return error.code
  if (error instanceof SubmissionFailure && ['OUTCOME_UNKNOWN', 'BUDGET_EXHAUSTED', 'RATE_LIMITED', 'PREDECESSOR_UNKNOWN', 'SCOPE_DENIED', 'DOMAIN_MISMATCH', 'INVALID_SIGNATURE', 'SEQUENCE_CONFLICT', 'QUEUE_FULL', 'PAYLOAD_TOO_LARGE'].includes(error.code)) return error.code
  return 'NETWORK_SOURCE_UNAVAILABLE'
}
const hex = (n: bigint) => '0x' + n.toString(16)
function fail(code: string): never { throw new NetworkBenchmarkError(503, code) }

export class HttpNetworkAdapter implements NetworkAdapter {
  private readonly source: ReturnType<typeof qualifiedSources>
  private readonly publisher: PublisherClient
  private readonly reader: ReaderEventClient
  private readonly control: PublisherPolicyClient
  constructor(private readonly environment: NetworkEnvironment, private readonly manifest: ApplicationManifest,
    private readonly research?: { scenario: string }) {
    if (manifest.domain.chainId === 1n) fail('NETWORK_MAINNET_FORBIDDEN')
    const e = environment
    const vars: Record<string, string> = {
      BB_DEPLOYMENT_MANIFEST_FILE: e.deploymentManifestFile,
      BB_DEPLOYMENT_MANIFEST_SHA256: e.deploymentManifestSha256,
      BB_EL_URL_FILE: e.elUrlFile,
      BB_CL_URL_FILE: e.clUrlFile,
      BB_RPC_SOURCE_ID: e.rpcSourceId,
    }
    this.source = qualifiedSources(manifest, (name) => vars[name] ?? '')
    const secret = (path: string) => readBounded(path, 8192).toString('utf8').trim()
    this.publisher = new PublisherClient(e.publisherOrigin, secret(e.publisherCredentialFile), manifest)
    this.reader = new ReaderEventClient(e.readerOrigin, secret(e.readerCredentialFile), manifest)
    this.control = new PublisherPolicyClient(e.publisherOrigin, secret(e.publisherControlCredentialFile), manifest.appId)
  }
  private rpc(method: string, params: unknown[], signal?: AbortSignal) {
    return networkWait(() => this.source.rpc(method, params), signal)
  }
  private beacon(path: string, signal?: AbortSignal) {
    return networkWait(() => this.source.beacon(path), signal)
  }
  async assertResearchAdmission(session: string, baseline: NetworkBaseline, signal?: AbortSignal) {
    if (!this.research || this.environment.source !== 'LOCAL_EL_CL') fail('NETWORK_RESEARCH_SCOPE_REQUIRED')
    const [policy, money, runtime] = await Promise.all([
      networkWait(() => this.control.current(session), signal),
      networkWait(() => this.control.senderBudget(session), signal),
      networkWait(() => this.control.runtimeDetails(session), signal),
    ])
    const budget = money.budget
    if (!budget || budget.payer !== this.environment.payer || budget.version !== policy.version ||
        policy.configDigest !== this.environment.policyDigest || budget.overcommitted ||
        BigInt(budget.deployment.totalBudgetWei) - BigInt(baseline.finalizedWei) > BigInt(baseline.ceilingWei) ||
        BigInt(budget.finalizedWei) + BigInt(budget.reservedWei) > BigInt(budget.deployment.totalBudgetWei)) fail('NETWORK_BUDGET_MISMATCH')
    if (runtime.appId !== this.manifest.appId || runtime.chainId !== String(this.manifest.domain.chainId) ||
        runtime.registry !== this.manifest.domain.verifyingContract || runtime.intakePaused) fail('NETWORK_RUNTIME_BLOCKED')
    // A research RPC outage and an UNKNOWN sender intent do not prevent durable
    // intake. The real sender retains its nonce/reservation/finality gates.
  }
  async inspect(session: string, signal?: AbortSignal): Promise<NetworkInspection> {
    const e = this.environment
    await networkWait(() => this.source.checkDeployment(), signal)
    const [genesisRaw, specRaw, headRaw, policy, money, runtime] = await Promise.all([
      this.beacon('/eth/v1/beacon/genesis', signal),
      this.beacon('/eth/v1/config/spec', signal),
      this.beacon('/eth/v2/beacon/blocks/head', signal),
      networkWait(() => this.control.current(session), signal),
      networkWait(() => this.control.senderBudget(session), signal),
      networkWait(() => this.control.runtimeDetails(session), signal),
      this.publisher.preflight(signal),
      // The reader's own health gate checks its store, manifest and EL/CL source.
      fetch(e.readerOrigin + '/health/ready', { redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000) }).then(async (r) => {
        const ok = r.ok
        await r.body?.cancel()
        if (!ok) fail('NETWORK_READER_UNAVAILABLE')
      }),
    ])
    signal?.throwIfAborted()
    const genesis = z.object({ data: z.object({ genesis_validators_root: hash }) }).parse(genesisRaw)
    const spec = z.object({ data: z.object({ DEPOSIT_CHAIN_ID: decimal, SLOTS_PER_EPOCH: decimal, ELECTRA_FORK_EPOCH: decimal, FULU_FORK_EPOCH: decimal }) }).parse(specRaw).data
    const head = beaconBlock.parse(headRaw)
    if (BigInt(spec.SLOTS_PER_EPOCH) === 0n) fail('NETWORK_UNSUPPORTED_FORK')
    const epoch = BigInt(head.data.message.slot) / BigInt(spec.SLOTS_PER_EPOCH)
    if (genesis.data.genesis_validators_root !== e.consensusGenesisValidatorsRoot || spec.DEPOSIT_CHAIN_ID !== String(this.manifest.domain.chainId)) fail('NETWORK_DOMAIN_MISMATCH')
    if (BigInt(spec.ELECTRA_FORK_EPOCH) > epoch || BigInt(spec.FULU_FORK_EPOCH) <= epoch) fail('NETWORK_UNSUPPORTED_FORK')
    const budget = money.budget
    if (!budget || budget.payer !== e.payer || policy.configDigest !== e.policyDigest || budget.version !== policy.version || policy.document.scheduler?.algorithm !== 'blobbus_v1') fail('NETWORK_POLICY_MISMATCH')
    if (runtime.appId !== this.manifest.appId || runtime.chainId !== String(this.manifest.domain.chainId) || runtime.registry !== this.manifest.domain.verifyingContract) fail('NETWORK_DOMAIN_MISMATCH')
    if (runtime.halt || runtime.intakePaused || runtime.dispatchPaused || runtime.unknownAttempts !== '0' || budget.overcommitted) fail('NETWORK_RUNTIME_BLOCKED')
    const [latest, pending] = await Promise.all(['latest', 'pending'].map((tag) => this.rpc('eth_getTransactionCount', [e.payer, tag], signal).then((v) => BigInt(quantity.parse(v)))))
    if (latest! > pending!) fail('NETWORK_RPC_CONTRADICTION')
    const payload = head.data.message.body.execution_payload
    return { genesisHash: this.source.genesisHash, headNumber: payload.block_number, headHash: payload.block_hash, nonce: String(pending), latestNonce: String(latest), budget, policy, runtime }
  }
  async estimate(workload: NetworkWorkload, inspection: NetworkInspection, signal?: AbortSignal) {
    const eventIds: string[] = [], seen = new Set<string>(), lanes = new Map<string, { sequence: bigint; id: string }>()
    const transports = new Set<'BLOB' | 'CALLDATA'>()
    let upper = 0n
    const money = inspection.budget.limits
    const adversarial = this.research && /^W6-duplicates-(1|10)$/.test(this.research.scenario)
      ? researchNetworkWorkload.parse(workload) : undefined
    if (adversarial && (this.environment.source !== 'LOCAL_EL_CL' || adversarial.research.scenario !== this.research!.scenario)) fail('NETWORK_FAULT_WORKLOAD_MISMATCH')
    // Each immutable event is feasible on its own. The sum is a conservative
    // singleton estimate, not a claim about the eventual adaptive batch cost.
    for (const { envelope } of workload.events) {
      signal?.throwIfAborted()
      const v = await verifyEnvelope(envelope, this.manifest)
      if (!v.valid) {
        if (!adversarial || v.reason !== 'INVALID_SIGNATURE' || v.authenticAuthorized) fail('NETWORK_WORKLOAD_INVALID')
        eventIds.push(v.eventId)
        continue
      }
      const old = lanes.get(v.event.laneId)
      if (!adversarial && (seen.has(v.event.eventId) || BigInt(envelope.sequence) !== (old?.sequence ?? 0n) + 1n || envelope.previousEventId !== (old?.id ?? '0x' + '0'.repeat(64)))) fail('NETWORK_WORKLOAD_INVALID')
      eventIds.push(v.event.eventId)
      if (adversarial && seen.has(v.event.eventId)) continue
      seen.add(v.event.eventId)
      lanes.set(v.event.laneId, { sequence: BigInt(envelope.sequence), id: v.event.eventId })
      const batch = registryBatch({ chainId: this.manifest.domain.chainId, registry: this.manifest.domain.verifyingContract, appId: this.manifest.appId }, [v.event])
      const estimate = await estimateRegistryBatch((method, params) => this.rpc(method, params, signal), batch, undefined, inspection.budget.payer as Parameters<typeof estimateRegistryBatch>[3], {
        maxFeePerGas: BigInt(money.maxFeePerGas), maxPriorityFeePerGas: BigInt(money.maxPriorityFeePerGas), maxFeePerBlobGas: BigInt(money.maxFeePerBlobGas), maxGasLimit: BigInt(money.maxGasLimit), gasMarginBps: 12000n,
      }, { totalBudget: BigInt(money.totalBudgetWei), finalizedDebits: BigInt(inspection.budget.finalizedWei), activeUpperReservations: BigInt(inspection.budget.reservedWei), runRemaining: BigInt(inspection.budget.remainingWei) })
      const possible = [estimate.prices.calldata, estimate.prices.blob].filter((p) => p.feasible)
      if (!possible.length) fail('NETWORK_TRANSPORT_INFEASIBLE')
      for (const p of possible) transports.add(p.transport)
      upper += possible.reduce((best, p) => p.upperWei > best ? p.upperWei : best, possible[0]!.upperWei)
    }
    return { eventIds, upperEstimateWei: String(upper), possibleTransports: [...transports] }
  }
  private async publisherState(eventId: string, signal?: AbortSignal) {
    try { return await this.publisher.getStatus(eventId, signal) }
    catch (e) {
      if (e instanceof SubmissionFailure && ['NOT_FOUND', 'EVENT_NOT_FOUND'].includes(e.code)) return null
      throw e
    }
  }
  async admission(eventId: string, signal?: AbortSignal) {
    const status = await this.publisherState(eventId, signal)
    // A retained forensic content row is not a durable admission receipt.
    return !!status?.admissionState && !!status.acceptedAt && !!status.deadlineAt
  }
  async isKnown(eventId: string, signal?: AbortSignal) {
    if (await this.publisherState(eventId, signal)) return true
    try { await networkWait(() => this.reader.get(eventId), signal); return true }
    catch (e) {
      if (e instanceof ReaderEventFailure && e.status === 404) return false
      throw e
    }
  }
  submit(envelope: NetworkWorkload['events'][number]['envelope'], signal?: AbortSignal) { return this.publisher.submit(envelope, signal) }
  async observe(session: string, baseline: NetworkBaseline, ids: string[], previous: NetworkReceipt[], signal?: AbortSignal): Promise<NetworkSample> {
    await networkWait(() => this.source.checkDeployment(), signal)
    const head = block.parse(await this.rpc('eth_getBlockByNumber', ['latest', false], signal))
    if (BigInt(head.number) - BigInt(baseline.firstBlock) > BigInt(this.environment.maxScanBlocks)) fail('NETWORK_OBSERVATION_LIMIT')
    let final: z.infer<typeof block> | null = null
    try {
      const cl = beaconBlock.parse(await this.beacon('/eth/v2/beacon/blocks/finalized', signal)).data.message.body.execution_payload
      const el = block.parse(await this.rpc('eth_getBlockByNumber', ['finalized', false], signal))
      const canonical = block.parse(await this.rpc('eth_getBlockByNumber', [hex(BigInt(cl.block_number)), false], signal))
      if (el.hash !== cl.block_hash || el.number !== canonical.number || canonical.hash !== cl.block_hash || BigInt(el.number) > BigInt(head.number)) fail('NETWORK_FINALITY_MISMATCH')
      final = el
    } catch (error) {
      if (error instanceof NetworkBenchmarkError) throw error
      // Missing finality is represented as provisional; no invented final anchor.
    }
    const receipts: NetworkReceipt[] = []
    let contamination = false
    const txSchema = z.object({ hash, from: z.string(), to: z.string().nullable(), nonce: quantity, type: quantity })
    const receiptSchema = z.object({ transactionHash: hash, blockHash: hash, blockNumber: quantity, status: z.enum(['0x0', '0x1']), gasUsed: quantity, effectiveGasPrice: quantity, blobGasUsed: quantity.optional(), blobGasPrice: quantity.optional() })
    // A dedicated payer allows discovery of paid reverted and duplicate calls,
    // including receipts that cannot appear in the reader's successful-event index.
    for (let n = BigInt(baseline.firstBlock); n <= BigInt(head.number); n++) {
      signal?.throwIfAborted()
      const b = block.extend({ transactions: z.array(txSchema) }).parse(await this.rpc('eth_getBlockByNumber', [hex(n), true], signal))
      if (BigInt(b.number) !== n) fail('NETWORK_RPC_CONTRADICTION')
      for (const tx of b.transactions) {
        signal?.throwIfAborted()
        if (tx.from.toLowerCase() !== this.environment.payer || BigInt(tx.nonce) < BigInt(baseline.firstNonce)) continue
        if (receipts.length >= 2048) fail('NETWORK_OBSERVATION_LIMIT')
        if (tx.to?.toLowerCase() !== this.manifest.domain.verifyingContract || !['0x2', '0x3'].includes(tx.type)) contamination = true
        const r = receiptSchema.parse(await this.rpc('eth_getTransactionReceipt', [tx.hash], signal))
        if (r.transactionHash !== tx.hash || r.blockHash !== b.hash || BigInt(r.blockNumber) !== n) fail('NETWORK_RPC_CONTRADICTION')
        const gas = BigInt(r.gasUsed), price = BigInt(r.effectiveGasPrice), blobGas = BigInt(r.blobGasUsed ?? '0x0'), blobPrice = BigInt(r.blobGasPrice ?? '0x0')
        if (tx.type === '0x3' && (blobGas !== 131072n || r.blobGasPrice === undefined)) fail('NETWORK_RPC_CONTRADICTION')
        if (tx.type !== '0x3' && (blobGas !== 0n || blobPrice !== 0n)) fail('NETWORK_RPC_CONTRADICTION')
        receipts.push({ transactionHash: tx.hash, blockHash: b.hash, blockNumber: String(n), success: r.status === '0x1', transport: tx.type === '0x3' ? 'BLOB' : 'CALLDATA', gasUsed: String(gas), effectiveGasPrice: String(price), blobGasUsed: String(blobGas), blobGasPrice: String(blobPrice), actualWei: String(gas * price + blobGas * blobPrice), state: final && n <= BigInt(final.number) ? 'FINALIZED' : 'PROVISIONAL' })
      }
    }
    for (const old of previous) {
      if (receipts.some((r) => r.transactionHash === old.transactionHash && r.blockHash === old.blockHash)) continue
      if (old.state === 'FINALIZED') fail('NETWORK_FINALIZED_HISTORY_CONFLICT')
      receipts.push({ ...old, state: 'ORPHANED' })
    }
    const observations: NetworkEventObservation[] = []
    for (const eventId of ids) {
      signal?.throwIfAborted()
      try {
        const v = await networkWait(() => this.reader.get(eventId), signal)
        if (v.occurrencesTruncated) fail('NETWORK_OBSERVATION_LIMIT')
        const occurrences = v.occurrences.filter((o) => o.chainState !== 'ORPHANED' && o.publisher === this.environment.payer)
        observations.push({ eventId, found: true, verified: v.verification === 'VALID' && v.authorizationResult === 'AUTHORIZED' && v.schemaResult === 'VALID', available: occurrences.some((o) => o.availability === 'AVAILABLE'), included: occurrences.length > 0, finalized: occurrences.some((o) => o.chainState === 'FINALIZED' && o.availability === 'AVAILABLE' && receipts.some((r) => r.transactionHash === o.transactionHash && r.blockHash === o.blockHash && r.success && r.state === 'FINALIZED')), transactionHashes: occurrences.map((o) => o.transactionHash) })
      } catch (e) {
        if (!(e instanceof ReaderEventFailure && e.status === 404)) throw e
        observations.push({ eventId, found: false, verified: false, available: false, included: false, finalized: false, transactionHashes: [] })
      }
    }
    const [money, pending, latest] = await Promise.all([
      networkWait(() => this.control.senderBudget(session), signal),
      this.rpc('eth_getTransactionCount', [this.environment.payer, 'pending'], signal),
      this.rpc('eth_getTransactionCount', [this.environment.payer, 'latest'], signal),
    ])
    if (!money.budget || money.budget.payer !== this.environment.payer || BigInt(money.budget.finalizedWei) < BigInt(baseline.finalizedWei)) fail('NETWORK_BUDGET_MISMATCH')
    const stable = block.parse(await this.rpc('eth_getBlockByNumber', [head.number, false], signal))
    if (stable.hash !== head.hash) fail('NETWORK_HEAD_CHANGED')
    return { observations, receipts, reservedWei: money.budget.reservedWei, senderFinalizedDeltaWei: String(BigInt(money.budget.finalizedWei) - BigInt(baseline.finalizedWei)), pendingNonce: String(BigInt(quantity.parse(pending))), latestNonce: String(BigInt(quantity.parse(latest))), finalityAvailable: final !== null, contamination }
  }
}
