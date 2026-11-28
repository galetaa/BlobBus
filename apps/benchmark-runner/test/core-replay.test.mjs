import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, readFile, appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { coreModel, ModeledSender } from '../dist/core-model.js'
import { runCore } from '../dist/core-run.js'
import { verifyCore } from '../dist/verify-core.js'
import { study } from '../dist/plan.js'

test('nonce release follows mined inclusion and money follows finality', () => {
  const plan = study(),
    m = { ...coreModel(), finalityLagBlocks: 2 },
    sender = new ModeledSender(plan, m)
  const trace = plan.trace('medium'),
    slot = plan.fees.slotMs
  const intent = {
    prepared: slot - m.rpcAcceptanceDelayMs,
    batchHash: 'batch',
    transport: 'BLOB',
    eventIds: ['event'],
    upper: 10n ** 18n,
    gas: 27000n,
    gasLimit: 32400n,
    tip: 100n,
  }
  const first = sender.prepare(intent),
    included = [],
    finalized = []
  const observe = (i, changes = {}) =>
    sender.observe(
      { ...trace[i], gasUsed: '0', blobGasUsed: '0', ...changes },
      (t) => included.push(t.nonce),
      (t) => finalized.push(t.nonce),
    )
  assert.equal(first.rpcAt, slot)
  assert.throws(() => sender.prepare(intent), /INVALID_MODELED_RESERVATION/)
  observe(0)
  observe(1)
  assert.deepEqual(included, [])
  observe(2, { gasUsed: trace[2].gasLimit })
  observe(3, { blobGasUsed: String(plan.fees.gasPerBlob * plan.fees.maxBlobs) })
  observe(4, {
    baseFeePerGas: String(BigInt(plan.resources.maxFeePerGasWei) + 1n),
  })
  observe(5, {
    blobBaseFeeWei: String(BigInt(plan.resources.maxFeePerBlobGasWei) + 1n),
  })
  assert.deepEqual(included, [])
  observe(6, {
    baseFeePerGas: String(BigInt(plan.resources.maxFeePerGasWei) - 2n),
    blobBaseFeeWei: '7',
  })
  const fee =
    intent.gas * BigInt(plan.resources.maxFeePerGasWei) +
    BigInt(plan.fees.gasPerBlob) * 7n
  assert.deepEqual(included, [0])
  assert.equal(sender.provisional, fee)
  assert.equal(sender.finalized, 0n)
  assert.equal(sender.reserved, intent.upper)
  const second = sender.prepare({
    ...intent,
    transport: 'CALLDATA',
    prepared: 6 * slot + 1000,
  })
  assert.equal(second.nonce, 1)
  observe(7, { baseFeePerGas: '103' })
  const paid2 = 203n * intent.gas
  assert.equal(sender.reserved, 2n * intent.upper)
  assert.equal(sender.provisional, fee + paid2)
  observe(8)
  assert.deepEqual(finalized, [0])
  assert.equal(sender.finalized, fee)
  assert.equal(sender.reserved, intent.upper)
  observe(9)
  observe(10)
  assert.deepEqual(finalized, [0, 1])
  assert.equal(sender.provisional, 0n)
  assert.equal(sender.reserved, 0n)
  assert.equal(sender.finalized, fee + paid2)
})

test('signed run reproduces all bytes, preserves unresolved costs and detects journal tampering', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bb-core-test-')),
    target = join(dir, 'w1')
  try {
    const spec = ['W1-01', '1', 'pseudorandom', 'medium', 'blobbus_v1', target]
    const run = await runCore(spec)
    assert.equal(run.offered, 193)
    const r = run.results[0]
    assert.equal(r.steady.offered, 176)
    assert.equal(
      r.steady.applied + r.steady.applicationCensored,
      r.steady.offered,
    )
    assert.equal(r.financialStatus, 'UNRESOLVED')
    assert.ok(r.provisionalWei > 0n && r.upperReservedWei >= r.provisionalWei)
    await assert.rejects(runCore(spec), /EEXIST/)
    const verified = await verifyCore(target)
    assert.equal(verified.resultSha256, run.resultSha256)
    const original = await readFile(join(target, 'result.json'))
    await appendFile(join(target, 'blobbus_v1.jsonl.gz'), Uint8Array.of(0))
    await assert.rejects(verifyCore(target), /JOURNAL_REPLAY_MISMATCH/)
    assert.deepEqual(await readFile(join(target, 'result.json')), original)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('online decisions have the same prefix after changing future offers and fees', async () => {
  const plan = study(),
    model = coreModel(),
    row = plan.core.find((x) => x.id === 'W1-1'),
    cut = 30000
  const { CoreReplay } = await import('../dist/core-replay.js')
  const { cohort } = await import('../dist/cohort.js')
  const records = [],
    producers = []
  for await (const item of cohort(
    row,
    1,
    'pseudorandom',
    plan.version,
    cut + 12000,
    {
      onVerifiedOffer(e, t) {
        records.push({ e, t })
      },
    },
  )) {
    if (item.kind === 'manifest')
      producers.push(
        ...item.application.allowedProducerEpochs.map((x) => x.producer),
      )
  }
  const headers = plan.trace('medium')
  const changed = headers.map((h) =>
    h.observedAtMs > cut ? { ...h, baseFeePerGas: '900000000000' } : h,
  )
  function rows(trace, includeFuture) {
    const output = []
    const engine = new CoreReplay(
      { ...plan, censorAtMs: cut + 12000 },
      model,
      trace,
      'blobbus_v1',
      producers,
      [1],
      3982n,
      (kind, item) => {
        if (kind !== 'EVENT' && item.at <= cut) output.push([kind, item])
      },
    )
    for (const { e, t } of records)
      if (t <= cut || includeFuture) engine.offer(e, t)
    engine.finish()
    return output
  }
  const prefix = rows(headers, true)
  assert.ok(records.some((x) => x.t > cut))
  assert.ok(prefix.some(([kind]) => kind === 'PREPARED'))
  assert.deepEqual(prefix, rows(changed, false))
})
