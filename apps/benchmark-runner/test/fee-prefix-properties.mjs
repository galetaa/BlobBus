// Synthetic online-policy conformance. No held-out inputs or tuning are used.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import process from 'node:process'
import { parseArgs } from 'node:util'
import {
  campaignBudget,
  campaignInteger,
} from '../../../scripts/test/campaign-budget.mjs'
import { cohort } from '../dist/cohort.js'
import { coreModel } from '../dist/core-model.js'
import { CoreReplay } from '../dist/core-replay.js'
import { feeTrace } from '../dist/fees.js'
import { study } from '../dist/plan.js'

const { values } = parseArgs({
  options: {
    seed: { type: 'string', default: 'bb-fee-prefix-v1' },
    start: { type: 'string', default: '0' },
    cases: { type: 'string' },
    output: { type: 'string' },
  },
})
assert(values.output && /^[a-z0-9-]{1,64}$/.test(values.seed))
const start = campaignInteger(values.start, 0, Number.MAX_SAFE_INTEGER)
const plan = study()
const model = coreModel()
const records = []
let grants
for await (const row of cohort(
  plan.core.find((r) => r.id === 'W1-1'),
  1,
  'pseudorandom',
  plan.version,
  24000,
  { onVerifiedOffer: (record) => records.push(record) },
)) {
  if (row.kind === 'manifest')
    grants = row.application.allowedProducerEpochs.map((r) => r.producer)
}
assert(records.length >= 8 && grants.length)
const encode = (value) =>
  JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? String(v) : v))
const totals = Object.fromEntries(
  plan.presets.map((preset) => [
    preset,
    { cases: 0, decisions: 0, prepared: 0 },
  ]),
)
const digest = createHash('sha256')
function example(index) {
  const entropy = createHash('sha256')
    .update(values.seed + '/' + index)
    .digest()
  const { fees } = plan
  const pivot = 1 + (entropy[0] % 8)
  const cut = pivot * fees.slotMs + fees.observedDelayMs + (entropy[1] % 3) - 1
  const preset = plan.presets[index % plan.presets.length]
  const n = 1 + (entropy[2] % 8)
  const schedules = Array.from(
    { length: n },
    (_, i) => Math.floor((i * (cut - 1000)) / n) + entropy[3 + i],
  )
  const horizon = (pivot + 3) * fees.slotMs
  const profile = {
    ...fees.profiles[entropy[11] % fees.profiles.length],
    gasUsedPercentCycle: Array.from(
      { length: pivot + 4 },
      (_, i) => entropy[12 + i] % 100,
    ),
    blobsUsedCycle: Array.from(
      { length: pivot + 4 },
      (_, i) => entropy[20 + i] % (fees.maxBlobs + 1),
    ),
  }
  const history = feeTrace(fees, profile, horizon)
  const alternate = feeTrace(
    fees,
    {
      ...profile,
      gasUsedPercentCycle: profile.gasUsedPercentCycle.map((use, i) =>
        i > pivot ? (use + 50) % 101 : use,
      ),
      blobsUsedCycle: profile.blobsUsedCycle.map((use, i) =>
        i > pivot ? fees.maxBlobs - use : use,
      ),
    },
    horizon,
  )
  const visible = history.filter((h) => h.observedAtMs <= cut)
  assert.deepEqual(
    alternate.filter((h) => h.observedAtMs <= cut),
    visible,
  )
  assert(
    alternate.some(
      (h, i) =>
        h.observedAtMs > cut && h.baseFeePerGas !== history[i].baseFeePerGas,
    ),
  )
  function run(trace) {
    const output = []
    const engine = new CoreReplay(
      plan,
      model,
      trace,
      preset,
      grants,
      [1],
      3982n,
      (kind, row) => output.push([kind, row]),
    )
    for (const [i, at] of schedules.entries()) engine.offer(records[i], at)
    engine.advance(cut)
    assert.equal(engine.sender.observed?.blockHash, visible.at(-1).blockHash)
    return { output, progress: engine.progress(), funds: engine.sender.funds }
  }
  // Replay may peek at the next arrival time to drive its calendar. Reading
  // any fee, gas statistic or block identity before observation is an error.
  const guarded = alternate.map((h) =>
    h.observedAtMs <= cut
      ? h
      : new Proxy(h, {
          get(target, key) {
            if (key !== 'observedAtMs')
              throw Error('FUTURE_HEADER_READ ' + String(key))
            return target.observedAtMs
          },
        }),
  )
  const prefix = run(visible)
  assert.deepEqual(run(guarded), prefix)
  const decisions = prefix.output.filter(([kind]) => kind === 'DECISION').length
  assert(decisions > 0)
  const entry = totals[preset]
  entry.cases++
  entry.decisions += decisions
  entry.prepared += prefix.output.filter(([kind]) => kind === 'PREPARED').length
  digest.update(
    encode([
      index,
      preset,
      cut,
      schedules,
      history.at(-1).blockHash,
      alternate.at(-1).blockHash,
      prefix,
    ]) + '\n',
  )
}
const budget = campaignBudget(values.cases, undefined, 64)
let completed = 0
let failure
try {
  for (; budget.more(completed); completed++) example(start + completed)
} catch (error) {
  failure = { index: start + completed, reason: error.message.slice(0, 512) }
  process.exitCode = 1
}
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
writeFileSync(
  values.output,
  JSON.stringify(
    {
      requirements: ['REQ-BENCH-002', 'REQ-SCH-007', 'REQ-TEST-003'],
      seed: values.seed,
      start,
      requested: budget.requested,
      completed,
      totals,
      modelSha256: model.sha256,
      traceSha256: digest.digest('hex'),
      timing: budget.timing(),
      commit: git('rev-parse', 'HEAD'),
      trackedChanges: Boolean(
        git('status', '--porcelain', '--untracked-files=no'),
      ),
      node: process.version,
      failure,
    },
    null,
    2,
  ) + '\n',
  { flag: 'wx' },
)
if (failure)
  throw new Error(
    'FEE_PREFIX_MISMATCH at ' + failure.index + ': ' + failure.reason,
  )
