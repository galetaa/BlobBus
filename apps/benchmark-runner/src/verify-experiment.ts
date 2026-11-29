import { createHash } from 'node:crypto'
import { createReadStream, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGunzip } from 'node:zlib'
import { createInterface } from 'node:readline'
import { digest } from './plan.js'
import { json } from './core-profile.js'
import { experimentProfile, researchModel, type ExperimentProfile } from './experiments.js'
import { runExperiment } from './experiment-run.js'
import { failureClock, failureTimeline } from './faults.js'

type Row = Record<string, unknown>
function object(input: unknown): Row {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('INVALID_RESEARCH_DOCUMENT')
  return input as Row
}
function readJson(path: string, max = 16777216) {
  const bytes = readFileSync(path)
  if (bytes.length > max) throw Error('RESEARCH_DOCUMENT_TOO_LARGE')
  return object(JSON.parse(bytes.toString('utf8')))
}
const text = (r: Row, key: string) => {
  if (typeof r[key] !== 'string') throw Error('INVALID_RESEARCH_TEXT ' + key)
  return r[key] as string
}
const number = (r: Row, key: string) => {
  const n = r[key]
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw Error('INVALID_RESEARCH_INTEGER ' + key)
  return n
}
const amount = (r: Row, key: string) => {
  const v = r[key]
  if (typeof v !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(v)) throw Error('INVALID_RESEARCH_WEI ' + key)
  return BigInt(v)
}
const strings = (r: Row, key: string) => {
  if (!Array.isArray(r[key]) || !(r[key] as unknown[]).every((v) => typeof v === 'string')) throw Error('INVALID_RESEARCH_LIST ' + key)
  return r[key] as string[]
}
async function fileDigest(path: string) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}
async function* journalRows(path: string) {
  const stream = createReadStream(path).pipe(createGunzip())
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      if (line.length > 2097152) throw Error('RESEARCH_JOURNAL_ROW_TOO_LARGE')
      yield object(JSON.parse(line))
    }
  } finally { lines.close(); stream.destroy() }
}
interface AuditIntent {
  hash: string; eventIds: string[]; transport: string; upper: bigint; gas: bigint; limit: bigint; tip: bigint
  acceptedAt: number | null; block: number | null; blockHash: string | null; actual: bigint | null
  finalized: number | null; outcome: string; fetchedAt: number | null; includedAt: number | null
}
// A second implementation checks journal conservation, receipt arithmetic,
// canonical rollback, admission-to-application ordering and fault-window effects.
// Full deterministic replay below additionally checks policy choices and bytes.
export async function auditResearchLedger(path: string, profile: ExperimentProfile, result: Row) {
  const intents = new Map<number, AuditIntent>(), reservedEvents = new Set<string>()
  const accepted = new Map<string, { at: number; lane: string; sequence: bigint; parent: string }>()
  const validCandidates = new Set<string>(), applied = new Map<string, number>(), available = new Map<string, number>()
  const canonicalFinal = new Map<string, number>(), firstRpc = new Map<string, number>()
  const blocked = new Set<string>(), tips = new Map<string, { id: string; sequence: bigint }>()
  const clock = failureClock(profile.failure), reorgs = failureTimeline(profile.failure).filter((f) => f.kind === 'pre-final-reorg')
  const occupancy = new Map<number, { gas: bigint; blob: bigint }>()
  let at = 0, reserved = 0n, provisional = 0n, finalized = 0n, requests = 0, orphaned = 0, finals = 0
  const get = (row: Row) => {
    const tx = intents.get(number(row, 'nonce'))
    if (!tx) throw Error('RESEARCH_UNKNOWN_NONCE')
    if (row.intentHash !== undefined && row.intentHash !== tx.hash) throw Error('RESEARCH_INTENT_CHANGED')
    return tx
  }
  for await (const row of journalRows(path)) {
    const kind = text(row, 'kind')
    if (row.at !== undefined) {
      const next = number(row, 'at')
      if (next < at || next > profile.plan.censorAtMs) throw Error('RESEARCH_JOURNAL_CLOCK')
      at = next
    }
    const fault = clock(at)
    if (kind === 'REQUEST') {
      requests++
      if (typeof row.valid !== 'boolean') throw Error('RESEARCH_REQUEST_VALIDITY_MISSING')
      if (row.valid) validCandidates.add(text(row, 'eventId'))
    } else if (kind === 'ACCEPTED') {
      const id = text(row, 'eventId')
      if (accepted.has(id) || !validCandidates.has(id) || blocked.has(text(row, 'lane'))) throw Error('RESEARCH_INVALID_ADMISSION')
      accepted.set(id, { at, lane: text(row, 'lane'), sequence: amount(row, 'sequence'), parent: text(row, 'parent') })
    } else if (kind === 'DUPLICATE') {
      if (accepted.get(text(row, 'eventId'))?.at !== number(row, 'acceptedAt')) throw Error('RESEARCH_DUPLICATE_DRIFT')
    } else if (kind === 'REFUSAL' && row.reason === 'SEQUENCE_CONFLICT') {
      blocked.add(text(row, 'lane'))
      if (row.retry !== false || row.authenticated !== true) throw Error('RESEARCH_CONFLICT_RETRY')
    } else if (kind === 'PREPARED') {
      const nonce = number(row, 'nonce'), ids = strings(row, 'eventIds'), transport = text(row, 'transport')
      if (nonce !== intents.size || !['BLOB', 'CALLDATA'].includes(transport) || !ids.length || new Set(ids).size !== ids.length)
        throw Error('RESEARCH_INVALID_PREPARATION')
      for (const id of ids) {
        const event = accepted.get(id)
        if (!event || event.at > at || blocked.has(event.lane) || reservedEvents.has(id)) throw Error('RESEARCH_INELIGIBLE_PREPARATION')
        reservedEvents.add(id)
      }
      const upper = amount(row, 'upperWei'), limit = amount(row, 'gasLimit'), gas = amount(row, 'gasEstimate')
      const expected = limit * BigInt(profile.plan.resources.maxFeePerGasWei)
        + (transport === 'BLOB' ? BigInt(profile.plan.fees.gasPerBlob) * BigInt(profile.plan.resources.maxFeePerBlobGasWei) : 0n)
      if (upper !== expected || gas > limit || reserved + finalized + upper > BigInt(profile.plan.resources.totalBudgetWei)) throw Error('RESEARCH_BUDGET_LEDGER')
      reserved += upper
      intents.set(nonce, { hash: text(row, 'intentHash'), eventIds: ids, transport, upper, gas, limit, tip: amount(row, 'tipWei'),
        acceptedAt: null, block: null, blockHash: null, actual: null, finalized: null, outcome: text(row, 'outcome'), fetchedAt: null, includedAt: null })
    } else if (kind === 'RPC_EXECUTED') {
      const tx = get(row)
      if (!fault.rpcAvailable || tx.acceptedAt !== null) throw Error('RESEARCH_RPC_EXECUTED_DURING_OUTAGE')
      tx.acceptedAt = at
    } else if (kind === 'RPC_ACCEPTED') {
      const tx = get(row)
      if (tx.acceptedAt !== at || !fault.rpcAvailable || fault.dropRpcReply || row.responseObserved !== true) throw Error('RESEARCH_INVENTED_RPC_TIMESTAMP')
      for (const id of tx.eventIds) if (!firstRpc.has(id)) firstRpc.set(id, at)
    } else if (kind === 'RPC_UNKNOWN') {
      if (!fault.dropRpcReply || !fault.rpcAvailable || get(row).acceptedAt === null) throw Error('RESEARCH_INVALID_UNKNOWN')
    } else if (kind === 'RPC_UNAVAILABLE') {
      if (fault.rpcAvailable || row.executed !== false) throw Error('RESEARCH_INVALID_RPC_OUTAGE')
    } else if (kind === 'CHAIN_INCLUDED') {
      const tx = get(row), n = Number(text(row, 'block')), h = profile.trace[n]
      if (!h || tx.block !== null || tx.acceptedAt === null || tx.acceptedAt >= n * profile.plan.fees.slotMs || h.observedAtMs !== at)
        throw Error('RESEARCH_INVALID_INCLUSION')
      const execution = BigInt(h.baseFeePerGas) + tx.tip, cap = BigInt(profile.plan.resources.maxFeePerGasWei)
      const price = execution > cap ? cap : execution
      const blobGas = tx.transport === 'BLOB' ? BigInt(profile.plan.fees.gasPerBlob) : 0n
      const blobPrice = tx.transport === 'BLOB' ? BigInt(h.blobBaseFeeWei) : 0n
      const paid = tx.gas * price + blobGas * blobPrice
      if (amount(row, 'gasUsed') !== tx.gas || amount(row, 'effectiveGasPrice') !== price || BigInt(number(row, 'blobGasUsed')) !== blobGas
        || amount(row, 'blobGasPrice') !== blobPrice || amount(row, 'actualWei') !== paid || paid > tx.upper)
        throw Error('RESEARCH_RECEIPT_ARITHMETIC')
      const used = occupancy.get(n) ?? { gas: BigInt(h.gasUsed), blob: BigInt(h.blobGasUsed) }
      used.gas += tx.limit; used.blob += blobGas
      if (used.gas > BigInt(h.gasLimit) || used.blob > BigInt(profile.plan.fees.maxBlobs * profile.plan.fees.gasPerBlob)
        || BigInt(h.baseFeePerGas) > cap || (blobGas && blobPrice > BigInt(profile.plan.resources.maxFeePerBlobGasWei)))
        throw Error('RESEARCH_BLOCK_CAPACITY')
      occupancy.set(n, used)
      tx.block = n; tx.blockHash = text(row, 'blockHash'); tx.actual = paid; provisional += paid; tx.includedAt = at
    } else if (kind === 'ORPHANED') {
      const tx = get(row)
      if (!reorgs.some((r) => r.observedAtMs === at) || tx.block === null || tx.finalized !== null || tx.blockHash !== row.blockHash
        || amount(row, 'rollbackWei') !== tx.actual) throw Error('RESEARCH_INVALID_ROLLBACK')
      provisional -= tx.actual!; orphaned++
      tx.block = null; tx.blockHash = null; tx.actual = null; tx.acceptedAt = null; tx.includedAt = null
    } else if (kind === 'FINALIZED') {
      const tx = get(row), finalityBlock = number(row, 'finalityBlock')
      if (tx.finalized !== null || tx.block === null || finalityBlock < tx.block + profile.model.finalityLagBlocks
        || !fault.rpcAvailable || profile.trace[finalityBlock]?.observedAtMs !== at || amount(row, 'actualWei') !== tx.actual)
        throw Error('RESEARCH_INVALID_FINALITY')
      tx.finalized = at; finalized += tx.actual!; provisional -= tx.actual!; reserved -= tx.upper; finals++
      if (tx.outcome === 'SUCCESS') for (const id of tx.eventIds) {
        if (canonicalFinal.has(id)) throw Error('RESEARCH_DOUBLE_FINALITY')
        canonicalFinal.set(id, at)
      }
    } else if (kind === 'READER_FETCHED') {
      const tx = get(row)
      if (tx.includedAt === null || at < tx.includedAt + researchModel.archiveFetchMs
        || (tx.transport === 'BLOB' ? !fault.archiveAvailable : !fault.rpcAvailable)) throw Error('RESEARCH_INVALID_RETRIEVAL')
      tx.fetchedAt = at
    } else if (kind === 'VERIFIED_AVAILABLE') {
      const tx = get(row)
      if (tx.fetchedAt === null || at <= tx.fetchedAt || result.readerGuarantee !== 'MODELED_VERIFIED_READER') throw Error('RESEARCH_INVALID_VERIFICATION')
      if (json(strings(row, 'eventIds')) !== json(tx.eventIds)) throw Error('RESEARCH_VERIFIED_SET_DRIFT')
      for (const id of tx.eventIds) if (!available.has(id)) available.set(id, at)
    } else if (kind === 'APPLIED') {
      for (const id of strings(row, 'eventIds')) {
        const e = accepted.get(id), verified = available.get(id)
        if (!e || verified === undefined || verified > at || !canonicalFinal.has(id) || applied.has(id) || blocked.has(e.lane))
          throw Error('RESEARCH_INVALID_APPLICATION')
        const tip = tips.get(e.lane)
        if (e.sequence !== (tip?.sequence ?? 0n) + 1n || (tip && e.parent !== tip.id)) throw Error('RESEARCH_APPLICATION_GAP')
        tips.set(e.lane, { id, sequence: e.sequence }); applied.set(id, at)
      }
    } else if (kind === 'DIAGNOSTIC_DELIVERED') {
      if (result.readerGuarantee !== 'DIAGNOSTIC_UNVERIFIED_READER' || row.verified !== false) throw Error('RESEARCH_DIAGNOSTIC_GUARANTEE')
    } else if (kind === 'EVENT') {
      const id = text(row, 'id')
      if ((accepted.get(id)?.at ?? null) !== row.accepted || (canonicalFinal.get(id) ?? null) !== row.finalized
        || (available.get(id) ?? null) !== row.verifiedAvailable || (applied.get(id) ?? null) !== row.consumerApplied
        || (firstRpc.get(id) ?? null) !== row.rpc) throw Error('RESEARCH_EVENT_LEDGER_MISMATCH')
    }
    if (reserved < 0n || provisional < 0n || finalized < 0n || provisional > reserved) throw Error('RESEARCH_NEGATIVE_LEDGER')
  }
  if (requests !== result.requests || finalized !== amount(result, 'finalizedWei') || provisional !== amount(result, 'provisionalWei')
    || reserved !== amount(result, 'upperReservedWei') || orphaned !== result.orphanedOccurrences || finals !== result.paidTransactions)
    throw Error('RESEARCH_TOTAL_LEDGER_MISMATCH')
  const coverage = [object(result.warmup), object(result.steady)]
  if (coverage.reduce((n, g) => n + number(g, 'applied'), 0) !== applied.size
    || coverage.reduce((n, g) => n + number(g, 'canonicalFinalized'), 0) !== canonicalFinal.size
    || coverage.some((g) => number(g, 'applied') + number(g, 'applicationCensored') !== number(g, 'offered')))
    throw Error('RESEARCH_COVERAGE_LEDGER_MISMATCH')
  const subtotal = object(result.paidSubtotalsWei)
  if (amount(subtotal, 'data') + amount(subtotal, 'revert') + amount(subtotal, 'duplicate') !== finalized)
    throw Error('RESEARCH_PAID_SUBTOTAL_MISMATCH')
  return { finalizedWei: String(finalized), provisionalWei: String(provisional), upperReservedWei: String(reserved),
    nonceFamilies: intents.size, orphanedOccurrences: orphaned, paidTransactions: finals, applied: applied.size }
}
export async function verifyExperiment(dir: string) {
  const manifest = readJson(join(dir, 'manifest.json'), 1048576), result = readJson(join(dir, 'result.json'))
  if (manifest.version !== researchModel.version || result.version !== 'bb1-research-result-v1') throw Error('UNKNOWN_RESEARCH_VERSION')
  const invocation = object(manifest.invocation), args = strings(invocation, 'args'), options = object(invocation.options)
  const experiment = text(options, 'experiment')
  const budgetLimitWei = options.budgetLimitWei === undefined ? undefined : text(options, 'budgetLimitWei')
  const profile = await experimentProfile(args, { experiment, budgetLimitWei })
  if (digest(json(profile.manifest) + '\n') !== digest(readFileSync(join(dir, 'manifest.json')))
    || result.manifestSha256 !== digest(readFileSync(join(dir, 'manifest.json')))
    || result.experimentSha256 !== profile.manifest.research.experimentSha256) throw Error('RESEARCH_MANIFEST_MISMATCH')
  if (!Array.isArray(result.files) || !Array.isArray(result.results)) throw Error('INVALID_RESEARCH_RESULT')
  const expectedFiles = ['cohort.jsonl.gz', ...profile.configurations.map((c) => c.journal + '.jsonl.gz')]
  if (json(result.files.map((f) => text(object(f), 'file'))) !== json(expectedFiles)) throw Error('RESEARCH_FILE_SET_MISMATCH')
  for (const raw of result.files) {
    const file = object(raw)
    if (await fileDigest(join(dir, text(file, 'file'))) !== file.sha256) throw Error('RESEARCH_JOURNAL_HASH_MISMATCH')
  }
  const audits = []
  for (const [i, config] of profile.configurations.entries()) {
    const summary = object(result.results[i])
    if (summary.preset !== config.preset) throw Error('RESEARCH_POLICY_SET_MISMATCH')
    audits.push({ preset: config.preset, ...await auditResearchLedger(join(dir, config.journal + '.jsonl.gz'), profile, summary) })
  }
  const temp = await mkdtemp(join(tmpdir(), 'bb-research-replay-'))
  try {
    const replay = join(temp, 'run')
    const flags = ['--experiment', experiment, ...(budgetLimitWei === undefined ? [] : ['--budget-wei', budgetLimitWei])]
    const stop = result.status === 'STOPPED' ? readJson(join(dir, 'stop.json')) : undefined
    if (stop && (!['GENERATING', 'DRAINING'].includes(text(stop, 'phase')) || json(stop) !== json(result.stop))) throw Error('INVALID_RESEARCH_STOP')
    await runExperiment([...args, replay, ...flags], stop ? {
      phase: text(stop, 'phase') as 'GENERATING' | 'DRAINING', atMs: number(stop, 'atMs'), offered: number(stop, 'offered'),
    } : undefined)
    for (const file of ['manifest.json', 'result.json', ...expectedFiles, ...(stop ? ['stop.json'] : [])])
      if (await fileDigest(join(dir, file)) !== await fileDigest(join(replay, file))) throw Error('RESEARCH_REPLAY_MISMATCH ' + file)
  } finally { await rm(temp, { recursive: true, force: true }) }
  return { verified: true, version: researchModel.version, source: 'SIMULATED_EXOGENOUS', independentLedger: true,
    resultSha256: digest(readFileSync(join(dir, 'result.json'))), experimentSha256: result.experimentSha256,
    configurations: profile.configurations.length, audits }
}
export function readExperimentReport(dir: string, expectedSha256?: string) {
  const resultBytes = readFileSync(join(dir, 'result.json')), sha = digest(resultBytes)
  if (expectedSha256 && sha !== expectedSha256) throw Error('RESEARCH_RESULT_PIN_MISMATCH')
  const result = object(JSON.parse(resultBytes.toString())), manifest = readJson(join(dir, 'manifest.json'), 1048576)
  if (manifest.version !== researchModel.version || result.version !== 'bb1-research-result-v1'
    || result.manifestSha256 !== digest(readFileSync(join(dir, 'manifest.json')))) throw Error('RESEARCH_REPORT_MISMATCH')
  return { version: 'bb1-research-report-v1', source: 'SIMULATED_EXOGENOUS', evidenceClass: 'LOCAL_SIMULATION',
    manifest, result, resultSha256: sha,
    replayStatus: 'NOT_CHECKED_BY_REPORT_COMMAND',
    qualification: 'Run verify core on this directory for independent ledger audit and byte replay. This simulation is separate from live-chain qualification and historical frozen economic summaries.' }
}
