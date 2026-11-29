// REQ-TEST-003. Compare the actual file-backed consumer to six independent prefix counters.
import assert from 'node:assert/strict'
import {
  campaignBudget,
  campaignInteger,
} from '../../../scripts/test/campaign-budget.mjs'
import console from 'node:console'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { URL } from 'node:url'
import {
  businessColumns,
  projectionDigest,
} from '../../demo-producer/test/a2-fixture.mjs'
import { migrateConsumer } from '../dist/index.js'
import { delivery, events, expected, open, root } from './support.mjs'

const { values } = parseArgs({
  options: {
    start: { type: 'string', default: '0' },
    episodes: { type: 'string' },
    seconds: { type: 'string' },
    output: { type: 'string' },
  },
})
const start = campaignInteger(values.start, 0, Number.MAX_SAFE_INTEGER)
assert(values.output)
const seeds = [
  'gpu-consumer-a',
  'gpu-consumer-b',
  'gpu-consumer-c',
  'gpu-consumer-d',
]
assert.equal(
  createHash('sha256')
    .update(readFileSync(new URL('events.json', root)))
    .digest('hex'),
  expected.eventsSha256,
)
const templates = await Promise.all(events.map(delivery))
assert.equal(templates.length, 60)
function entropy(episode, step) {
  return createHash('sha256')
    .update(seeds[episode % seeds.length] + '/' + episode + '/' + step)
    .digest()
}
function nextAction(episode, step, heads) {
  if (step >= 190) {
    const i = step - 190
    return { kind: 'deliver', lane: i % 6, seq: 1 + Math.floor(i / 6), step }
  }
  const bytes = entropy(episode, step),
    lane = bytes[0] % 6,
    head = heads[lane],
    option = bytes[1] % 10
  if (option === 0) return { kind: 'reopen', step }
  const next = Math.min(10, head + 1)
  const seq =
    option === 1
      ? 1 + (bytes[2] % Math.max(1, head))
      : option === 2
        ? Math.min(10, next + 1 + (bytes[2] % 5))
        : option === 3
          ? 1 + (bytes[2] % 10)
          : next
  return {
    kind: option === 4 ? 'unavailable' : option === 5 ? 'included' : 'deliver',
    lane,
    seq,
    step,
  }
}

function statements(store) {
  return {
    cursors: store.db.prepare(
      'SELECT hex(last_event_id) AS id,last_sequence FROM local_cursors ORDER BY id',
    ),
    counts: store.db
      .prepare(`SELECT (SELECT count(*) FROM inbox) AS inbox, count(*) AS jobs,
      coalesce(sum(CAST(consumed_units AS INTEGER)),0) AS units FROM jobs`),
  }
}
function compare(queries, heads) {
  const cursors = heads
    .flatMap((seq, lane) =>
      seq
        ? [
            {
              id: events[(seq - 1) * 6 + lane].expectedEventId
                .slice(2)
                .toUpperCase(),
              last_sequence: String(seq),
            },
          ]
        : [],
    )
    .sort((a, b) => (a.id < b.id ? -1 : 1))
  assert.deepEqual(
    queries.cursors.all().map((r) => ({ ...r })),
    cursors,
    'durable lane heads',
  )
  const totals = heads.reduce(
    (r, h) => ({
      inbox: r.inbox + h,
      jobs: r.jobs + Math.ceil(h / 3),
      units: r.units + Math.floor(h / 3),
    }),
    { inbox: 0, jobs: 0, units: 0 },
  )
  assert.deepEqual(
    { ...queries.counts.get() },
    totals,
    'inbox and business effects',
  )
}

async function run(episode, actions, visit, finish) {
  const dir = mkdtempSync(join(tmpdir(), 'bb-consumer-properties-'))
  const path = join(dir, 'consumer.sqlite')
  let store
  try {
    migrateConsumer(path)
    store = open(path)
    let queries = statements(store)
    const heads = Array(6).fill(0)
    for (let i = 0; i < (actions?.length ?? 250); i++) {
      const action = actions ? actions[i] : nextAction(episode, i, heads)
      const { kind, lane, seq, step } = action
      visit?.(action)
      let want = 'REOPENED'
      if (kind === 'reopen') {
        store.db.close()
        store = undefined
        store = open(path)
        queries = statements(store)
      } else {
        const source = templates[(seq - 1) * 6 + lane]
        const item = {
          ...source,
          eligibility: {
            ...source.eligibility,
            occurrence: { ...source.eligibility.occurrence },
          },
        }
        const bytes = entropy(episode, step)
        const id = String(step + 1).padStart(12, '0')
        item.deliveryId = '80000000-0000-4000-8000-' + id
        item.eligibility.occurrence.publicationId =
          '90000000-0000-4000-8000-' + id
        item.eligibility.occurrence.transactionHash =
          '0x' + bytes.toString('hex')
        item.eligibility.occurrence.transport =
          bytes[3] % 2 ? 'BLOB' : 'CALLDATA'
        item.leaseToken = bytes.toString('base64url')
        if (kind === 'included')
          item.eligibility.occurrence.chainState = 'INCLUDED'
        if (kind === 'unavailable')
          item.eligibility.occurrence.availability = 'UNAVAILABLE'
        want =
          kind !== 'deliver'
            ? 'DELIVERY_VALIDATION_FAILED'
            : seq <= heads[lane]
              ? 'DUPLICATE'
              : seq === heads[lane] + 1
                ? 'APPLIED'
                : 'BLOCKED_GAP'
        let observed
        try {
          observed = await store.apply(item)
        } catch (error) {
          observed = error.message
        }
        assert.equal(observed, want, 'delivery outcome')
        if (want === 'APPLIED') heads[lane]++
      }
      compare(queries, heads)
      finish?.(action, want, heads)
    }
    if (!actions) assert.deepEqual(heads, [10, 10, 10, 10, 10, 10])
    if (heads.every((seq) => seq === 10)) {
      const rows = store.db
        .prepare('SELECT ' + businessColumns + ' FROM jobs ORDER BY job_id')
        .all()
        .map(Object.values)
      assert.equal(
        projectionDigest(rows),
        expected.businessSha256,
        'complete GPU projection',
      )
    }
  } finally {
    try {
      store?.db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

async function reduceTrace(episode, history, error) {
  // Delta debugging on fixed inputs. Replay against a new DB and independent
  // model each time. Keep increasing granularity until single removals fail.
  let reduced = history,
    parts = 2
  while (reduced.length > 1) {
    const width = Math.ceil(reduced.length / parts)
    let changed = false
    for (let i = 0; i < reduced.length; i += width) {
      const candidate = [...reduced.slice(0, i), ...reduced.slice(i + width)]
      try {
        await run(episode, candidate)
      } catch (e) {
        if (
          e.code === error.code &&
          e.message.split('\n')[0] === error.message.split('\n')[0]
        ) {
          reduced = candidate
          parts = Math.max(2, parts - 1)
          changed = true
          break
        }
      }
    }
    if (!changed) {
      if (parts >= reduced.length) break
      parts = Math.min(reduced.length, parts * 2)
    }
  }
  return reduced
}

const trace = createHash('sha256')
const report = {
  requirement: 'REQ-TEST-003',
  tests: ['T-PROTO-012', 'T-PROTO-014', 'T-REL-008'],
  seeds,
  start,
  stepsPerEpisode: 250,
  completedEpisodes: 0,
  checkedActions: 0,
  outcomes: {},
  fixtureSha256: expected.eventsSha256,
  expectedBusinessSha256: expected.businessSha256,
  node: process.version,
  commit: execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim(),
  trackedChanges: Boolean(
    execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      encoding: 'utf8',
    }).trim(),
  ),
}
const budget = campaignBudget(values.episodes, values.seconds, 400)
report.episodes = budget.requested
for (let episode = start; budget.more(report.completedEpisodes); episode++) {
  assert(Number.isSafeInteger(episode))
  const history = []
  try {
    await run(
      episode,
      undefined,
      (action) => history.push(action),
      (action, outcome, heads) => {
        trace.update(JSON.stringify([episode, action, outcome, heads]) + '\n')
        report.outcomes[outcome] = (report.outcomes[outcome] ?? 0) + 1
        report.checkedActions++
      },
    )
    report.completedEpisodes++
  } catch (error) {
    report.failure = {
      episode,
      seed: seeds[episode % seeds.length],
      message: error.message,
      original: history,
      minimized: await reduceTrace(episode, history, error),
    }
    process.exitCode = 1
    break
  }
}
report.timing = budget.timing()
report.traceSha256 = trace.digest('hex')
writeFileSync(values.output, JSON.stringify(report, null, 2) + '\n', {
  flag: 'wx',
})
console.log(
  JSON.stringify({
    episodes: report.completedEpisodes,
    actions: report.checkedActions,
    traceSha256: report.traceSha256,
  }),
)
