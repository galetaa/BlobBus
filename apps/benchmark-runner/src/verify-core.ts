import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createGunzip } from 'node:zlib'
import { z } from 'zod'
import { coreModel, type Header, type Study } from './core-model.js'
import { coreStatus, stopBoundary, type StopBoundary } from './core-stop.js'
import { runCore } from './core-run.js'
import { digest, study } from './plan.js'

const key = z.string().min(1)
const nat = z.number().int().nonnegative()
const wei = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .transform(BigInt)
const envelope = z.object({
  mode: z.enum(['training-grid', 'held-out-selected']).optional(),
  selectionSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  resources: z.object({ totalBudgetWei: z.string() }),
  scenario: key,
  seed: nat,
  fee: key,
  content: key,
  presets: z.array(key).min(1),
})
const prepared = z.object({
  nonce: nat,
  at: nat,
  batchHash: key,
  eventIds: z.array(key).min(1),
  transport: z.enum(['BLOB', 'CALLDATA']),
  gasEstimate: wei,
  gasLimit: wei,
  upperWei: wei,
  tipWei: wei,
})
const accepted = z.object({ nonce: nat, at: nat, batchHash: key })
const included = z.object({
  nonce: nat,
  at: nat,
  blockHash: key,
  gasUsed: wei,
  actualWei: wei,
})
const finality = z.object({
  nonce: nat,
  at: nat,
  finalityAnchor: key,
  includedBlock: nat,
  actualWei: wei,
})
const event = z.object({
  id: key,
  payloadBytes: nat.max(8192),
  cohort: z.enum(['warmup', 'steady']),
  offered: nat,
  accepted: nat.nullable(),
  rpc: nat.nullable(),
  included: nat.nullable(),
  finalized: nat.nullable(),
  consumerApplied: nat.nullable(),
  verifiedAvailable: nat.nullable(),
})
function check(condition: unknown, code: string): asserts condition {
  if (!condition) throw Error(code)
}
async function shaFile(file: string) {
  const sha = createHash('sha256')
  for await (const chunk of createReadStream(file)) sha.update(chunk)
  return sha.digest('hex')
}
interface Family {
  intent: z.infer<typeof prepared>
  rpc: number | null
  block: Header | null
  final: number | null
  paid: bigint | null
}
// Independently reconstruct the ledger from lifecycle evidence and inclusion-block prices.
async function auditLedger(
  file: string,
  trace: Header[],
  plan: Study,
  model: ReturnType<typeof coreModel>,
  stop?: StopBoundary,
) {
  const blocks = new Map(trace.map((h) => [h.blockHash, h]))
  const families: Family[] = [],
    positions = new Map<string, Family>(),
    seen = new Set<string>()
  const finalizedBytes = { warmup: 0, steady: 0 }
  let stopped = false
  const counts = {
    accepted: 0,
    refusalAttempts: 0,
    dispatched: 0,
    included: 0,
    finalized: 0,
    applied: 0,
  }

  let open: Family | null = null,
    finalizedWei = 0n,
    provisionalWei = 0n,
    reservedWei = 0n
  const cap = BigInt(plan.resources.maxFeePerGasWei),
    blobCap = BigInt(plan.resources.maxFeePerBlobGasWei)
  const stream = createReadStream(file)
  const unzip = createGunzip()
  stream.on('error', (err) => unzip.destroy(err)).pipe(unzip)
  const lines = createInterface({ input: unzip, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      const row: unknown = JSON.parse(line),
        { kind } = z.object({ kind: key }).parse(row)
      if (kind === 'REFUSAL') counts.refusalAttempts++
      if (kind === 'STOPPING') {
        check(
          !stopped &&
            !!stop &&
            z.object({ at: nat }).parse(row).at === stop.atMs,
          'STOP_BOUNDARY_MISMATCH',
        )
        stopped = true
      }
      if (
        stop &&
        ['ACCEPTED', 'REFUSAL', 'DECISION', 'PREPARED'].includes(kind)
      )
        check(
          !stopped && z.object({ at: nat }).parse(row).at < stop.atMs,
          'WORK_AFTER_STOP',
        )
      if (kind === 'PREPARED') {
        const r = prepared.parse(row)
        const blobGas =
          r.transport === 'BLOB' ? BigInt(plan.fees.gasPerBlob) : 0n
        check(
          !open &&
            r.nonce === families.length &&
            r.upperWei === r.gasLimit * cap + blobGas * blobCap,
          'INTENT_MISMATCH',
        )
        open = { intent: r, rpc: null, block: null, final: null, paid: null }
        families.push(open)
        reservedWei += r.upperWei
        check(
          reservedWei + finalizedWei <= BigInt(plan.resources.totalBudgetWei),
          'BUDGET_MISMATCH',
        )
        for (const id of r.eventIds) {
          check(!positions.has(id), 'DOUBLE_RESERVATION')
          positions.set(id, open)
        }
      } else if (kind === 'RPC_ACCEPTED') {
        const r = accepted.parse(row)
        check(
          open &&
            open.intent.nonce === r.nonce &&
            open.intent.batchHash === r.batchHash &&
            open.rpc === null &&
            r.at === open.intent.at + model.rpcAcceptanceDelayMs,
          'RPC_MISMATCH',
        )
        open.rpc = r.at
      } else if (kind === 'INCLUDED') {
        const r = included.parse(row),
          h = blocks.get(r.blockHash)
        check(
          h &&
            open &&
            open.intent.nonce === r.nonce &&
            open.rpc !== null &&
            h.observedAtMs === r.at &&
            open.rpc < Number(h.number) * plan.fees.slotMs,
          'INCLUSION_MISMATCH',
        )
        const i = open.intent,
          base = BigInt(h.baseFeePerGas),
          price = base + i.tipWei
        check(
          base <= cap &&
            r.gasUsed === i.gasEstimate &&
            r.gasUsed <= i.gasLimit &&
            BigInt(h.gasUsed) + i.gasLimit <= BigInt(h.gasLimit),
          'GAS_MISMATCH',
        )
        const blob = i.transport === 'BLOB' ? BigInt(plan.fees.gasPerBlob) : 0n
        if (blob)
          check(
            BigInt(h.blobBaseFeeWei) <= blobCap &&
              BigInt(h.blobGasUsed) + blob <= BigInt(plan.fees.maxBlobs) * blob,
            'BLOB_CAPACITY_MISMATCH',
          )
        const actual =
          r.gasUsed * (price > cap ? cap : price) +
          blob * BigInt(h.blobBaseFeeWei)
        check(
          actual === r.actualWei && actual <= i.upperWei,
          'INCLUSION_COST_MISMATCH',
        )
        open.block = h
        open.paid = actual
        provisionalWei += actual
        open = null
      } else if (kind === 'FINALIZED') {
        const r = finality.parse(row),
          f = families[r.nonce],
          h = blocks.get(r.finalityAnchor)
        check(
          h &&
            h.observedAtMs === r.at &&
            f?.block &&
            f.paid === r.actualWei &&
            f.final === null &&
            Number(f.block.number) === r.includedBlock &&
            Number(h.number) === r.includedBlock + model.finalityLagBlocks,
          'FINALITY_MISMATCH',
        )
        f.final = r.at
        provisionalWei -= r.actualWei
        finalizedWei += r.actualWei
        reservedWei -= f.intent.upperWei
      } else if (kind === 'EVENT') {
        const e = event.parse(row),
          f = positions.get(e.id)
        check(
          !seen.has(e.id) &&
            e.rpc === (f?.rpc ?? null) &&
            e.included === (f?.block?.observedAtMs ?? null) &&
            e.finalized === (f?.final ?? null) &&
            e.finalized === e.consumerApplied &&
            e.finalized === e.verifiedAvailable,
          'EVENT_LIFECYCLE_MISMATCH',
        )
        if (e.accepted !== null) counts.accepted++
        if (e.rpc !== null) counts.dispatched++
        if (e.included !== null) counts.included++
        if (e.finalized !== null) {
          counts.finalized++
          finalizedBytes[e.cohort] += e.payloadBytes
        }
        if (e.consumerApplied !== null) counts.applied++
        seen.add(e.id)
      }
    }
  } finally {
    lines.close()
    stream.destroy()
    unzip.destroy()
  }
  check(stopped === !!stop, 'MISSING_STOP_BOUNDARY')
  for (const id of positions.keys()) check(seen.has(id), 'MISSING_EVENT')
  return {
    offered: seen.size,
    finalizedBytes,
    progress: {
      ...counts,
      unmined: open ? 1 : 0,
      provisional: families.filter((f) => f.block !== null && f.final === null)
        .length,
    },
    finalizedWei,
    provisionalWei,
    upperReservedWei: reservedWei,
  }
}
// A replay with this exact runtime validates every input, decision and censored row.
// Restrict all user-supplied paths to fixed filenames or names from the regenerated result.
export async function verifyCore(dir: string) {
  const source = await readFile(join(dir, 'manifest.json'))
  if (JSON.parse(source.toString()).version === 'bb1-research-replay-v1') {
    const { verifyExperiment } = await import('./verify-experiment.js')
    return verifyExperiment(dir)
  }
  const m = envelope.parse(JSON.parse(source.toString()))
  const result = z
    .object({
      status: z.enum(['COMPLETED', 'STOPPED']),
      stop: stopBoundary.optional(),
      reviewSha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    })
    .parse(JSON.parse(await readFile(join(dir, 'result.json'), 'utf8')))
  check((result.status === 'STOPPED') === !!result.stop, 'INVALID_RUN_STOP')
  const work = await mkdtemp(join(tmpdir(), 'blobbus-core-verify-'))
  try {
    const target = join(work, 'run')
    const replay = await runCore(
      [
        m.scenario,
        String(m.seed),
        m.content,
        m.fee,
        m.mode === 'held-out-selected' ? 'selected'
          : m.mode ?? (m.presets.length === 1 ? m.presets[0]! : 'paired'),
        target,
        '--budget-wei',
        m.resources.totalBudgetWei,
        ...(m.mode === 'held-out-selected'
          ? ['--selection-file', join(dir, 'training-selection.json'), '--selection-sha256', m.selectionSha256 ?? ''] : []),
        ...(result.reviewSha256
          ? ['--review-sha256', result.reviewSha256]
          : []),
      ],
      result.stop,
    )
    check(
      (await shaFile(join(target, 'finish-or-stop'))) ===
        (await shaFile(join(dir, 'finish-or-stop'))),
      'CONTROL_DECISION_MISMATCH',
    )
    if (result.stop)
      check(
        (await shaFile(join(target, 'stop.json'))) ===
          (await shaFile(join(dir, 'stop.json'))),
        'STOP_REPLAY_MISMATCH',
      )
    check(
      digest(source) === (await shaFile(join(target, 'manifest.json'))),
      'MANIFEST_REPLAY_MISMATCH',
    )
    check(
      replay.resultSha256 === (await shaFile(join(dir, 'result.json'))),
      'RESULT_REPLAY_MISMATCH',
    )
    if (result.reviewSha256)
      check(
        (await shaFile(join(dir, 'dry-run.json'))) ===
          (await shaFile(join(target, 'dry-run.json'))),
        'DRY_RUN_REPLAY_MISMATCH',
      )
    const plan = study(),
      trace = plan.trace(m.fee),
      model = coreModel()
    plan.resources.totalBudgetWei = m.resources.totalBudgetWei
    const actual = JSON.parse(
      await readFile(join(target, 'result.json'), 'utf8'),
    ) as { files: { file: string; sha256: string }[] }
    for (const f of actual.files)
      check(
        (await shaFile(join(dir, f.file))) === f.sha256,
        'JOURNAL_REPLAY_MISMATCH ' + f.file,
      )
    const progress = coreStatus(dir).progress
    const replayProgress = coreStatus(target).progress
    check(
      progress &&
        replayProgress &&
        progress.phase === 'WRITING' &&
        progress.modelTimeMs === plan.censorAtMs &&
        progress.offered === replay.offered &&
        progress.plannedOffers === replayProgress.plannedOffers &&
        progress.policies.length === replay.results.length,
      'PROGRESS_MISMATCH',
    )
    for (const r of replay.results) {
      const journal = r.configuration?.journal ?? r.preset
      const a = await auditLedger(
        join(dir, journal + '.jsonl.gz'),
        trace,
        plan,
        model,
        result.stop,
      )
      const counters = progress.policies.find((p) => p.journal === journal)
      check(
        counters && 'dispatched' in counters &&
          Object.entries(a.progress).every(
            ([k, v]) => counters[k as keyof typeof a.progress] === v,
          ),
        'PROGRESS_MISMATCH',
      )
      check(
        a.offered === replay.offered &&
          a.finalizedBytes.warmup === r.warmup.uniqueFinalizedPayloadBytes &&
          a.finalizedBytes.steady === r.steady.uniqueFinalizedPayloadBytes &&
          a.finalizedWei === r.finalizedWei &&
          a.provisionalWei === r.provisionalWei &&
          a.upperReservedWei === r.upperReservedWei,
        'LEDGER_TOTAL_MISMATCH',
      )
    }
    return {
      source: model.series,
      verified: true,
      status: replay.status,
      resultSha256: replay.resultSha256,
      offered: replay.offered,
      presets: m.presets.length,
      ...(m.mode && { configurations: replay.results.length }),
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
