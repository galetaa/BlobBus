import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { loadApplicationManifest } from '@blobbus/config'
import { cohort } from '../dist/cohort.js'
import { coreModel } from '../dist/core-model.js'
import { CoreReplay } from '../dist/core-replay.js'
import { ResearchReplay } from '../dist/research-replay.js'
import { experimentCatalog, referencePolicy } from '../dist/experiments.js'
import { ReplayMaterial } from '../dist/replay-checkpoint.js'
import { study } from '../dist/plan.js'

test('model checkpoints resume the same signed offers, timers, journal bytes and exact costs', async () => {
  const plan = { ...study(), censorAtMs: 180000 }
  const model = { ...coreModel(), finalityLagBlocks: 2 }
  const row = plan.core.find(r => r.id === 'W1-1')
  const offers = []
  const corpus = []
  let application
  for await (const entry of cohort(row, 1, 'pseudorandom', plan.version, 56000, {
    onVerifiedOffer(record, at) { offers.push({ record, at }) },
  })) {
    if (entry.kind === 'offered') corpus.push(Buffer.from(JSON.stringify(entry) + '\n'))
    if (entry.kind === 'manifest')
      application = loadApplicationManifest(Buffer.from(JSON.stringify(entry.application) + '\n'), entry.manifestSha256,
        new Map([[entry.application.schemas[0].file, Buffer.from(entry.schemaFileUtf8)]]))
  }
  assert.ok(offers.length > 10)
  const oneRecord = new ReplayMaterial()
  const first = offers[0].record
  oneRecord.reference(new Map([[first.eventId, first]]))
  const corrupt = JSON.parse(corpus[0])
  corrupt.envelope.signature = '0x' + '00'.repeat(65)
  async function* invalidPrefix() { yield Buffer.from(JSON.stringify(corrupt) + '\n') }
  await assert.rejects(ReplayMaterial.open(oneRecord.checkpoint(), invalidPrefix(), application),
    /MISSING_REPLAY_CHECKPOINT_RECORD/)
  const grants = application.lanes.map(lane => lane.producer)
  const trace = plan.trace('medium')
  const failure = { id: 'resume', base: row.id, faults: [
    { kind: 'rpc-unavailable', atMs: 12000, durationMs: 17000 },
    { kind: 'lost-response', atMs: 29500, durationMs: 6000 },
    { kind: 'pre-final-reorg', atMs: 38000, depth: 1 },
  ] }
  const configurations = [
    ...plan.presets.map(preset => ({ kind: 'core', preset, policy: referencePolicy })),
    ...experimentCatalog().variants.filter(v => !v.adverse).flatMap(v =>
      v.targetPresets.map(preset => ({ kind: 'research', preset, policy: v.policy }))),
  ]
  for (const { kind, preset, policy } of configurations) {
    const run = async (pause) => {
      const journal = []
      const create = () => {
        const args = [plan, model, trace, preset, grants, [1], 3982n,
          (kind, item) => journal.push(JSON.stringify({ kind, ...item }, (_, v) => typeof v === 'bigint' ? String(v) : v))]
        return kind === 'core' ? new CoreReplay(...args) : new ResearchReplay(...args, policy, failure)
      }
      let replay = create()
      let pauses = 0
      async function restart() {
        const shared = ++pauses % 2 === 0 ? new ReplayMaterial() : undefined
        const snapshot = replay.checkpoint(shared)
        const previous = replay.progress()
        const damaged = Buffer.from(snapshot)
        damaged[damaged.length - 1] ^= 16
        await assert.rejects(create().restore(damaged, application), /CHECKPOINT_HASH/)
        replay = create()
        async function* prefix() {
          for (const line of corpus) { yield line.subarray(0, 7); yield line.subarray(7) }
        }
        const loaded = shared && await ReplayMaterial.open(shared.checkpoint(), prefix(), application)
        await replay.restore(snapshot, application, loaded)
        assert.deepEqual(replay.progress(), previous)
      }
      for (const [i, { record, at }] of offers.entries()) {
        if (kind === 'core') replay.offer(record, at)
        else replay.request({ valid: true, event: record }, at)
        if (pause && i % 11 === 0) await restart()
      }
      replay.advance(75000)
      if (pause) await restart()
      const result = replay.finish()
      if (preset === 'blobbus_v1' && policy === referencePolicy) {
        assert.ok(journal.some(line => line.includes('"PREPARED"')))
        assert.ok(journal.some(line => line.includes('"FINALIZED"')))
      }
      if (kind === 'research') assert.ok(journal.some(line => line.includes('"pre-final-reorg"')))
      return { result, journal }
    }
    assert.deepEqual(await run(true), await run(false))
  }
})
