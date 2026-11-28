import { BoundaryCheck } from './boundary.js'
import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { parseExactJson } from '@blobbus/config'
import { cohort } from './cohort.js'
import { study } from './plan.js'

async function* lines(path: string) {
  let parts: Buffer[] = [],
    size = 0
  const stream = createReadStream(path)
  try {
    for await (const chunk of stream) {
      const bytes: Buffer = chunk
      let offset = 0
      while (offset < bytes.length) {
        const lf = bytes.indexOf(10, offset),
          end = lf < 0 ? bytes.length : lf
        size += end - offset
        if (size > 1048576) throw Error('COHORT_LINE_TOO_LARGE')
        parts.push(bytes.subarray(offset, end))
        if (lf < 0) break
        yield Buffer.concat(parts, size)
        parts = []
        size = 0
        offset = lf + 1
      }
    }
    if (size) throw Error('COHORT_TRUNCATED')
  } finally {
    stream.destroy()
  }
}

export async function verifyCohort(path: string, report = false) {
  const input = lines(path)
  try {
    let current = await input.next()
    if (current.done) throw Error('COHORT_TRUNCATED')
    const header = parseExactJson(current.value, 1048576)
    if (
      !header ||
      typeof header !== 'object' ||
      !('scenario' in header) ||
      !('seed' in header) ||
      !('content' in header)
    )
      throw Error('INVALID_COHORT_HEADER')
    const plan = study(),
      selected = plan.offeredScenario(header.scenario)
    if (
      !selected ||
      ((selected.boundary || selected.scenarioId !== selected.row.id) &&
        header.content !== 'pseudorandom') ||
      typeof header.seed !== 'number' ||
      !Object.values(plan.seeds).flat().includes(header.seed) ||
      (header.content !== 'pseudorandom' && header.content !== 'zero80')
    )
      throw Error('INVALID_COHORT_HEADER')
    const fileHash = createHash('sha256')
    const actors = new Set<string>(),
      lanes = new Set<string>(),
      injections = new Map<string, number>()
    let warmup = 0,
      steady = 0,
      firstProducer = '',
      firstProducerEvents = 0

    const boundary = selected.boundary ? new BoundaryCheck() : undefined
    let preload: { preloaded: number; preloadedRowsSha256: string } | undefined
    let offered = 0,
      offeredRowsSha256 = ''
    for await (const expected of cohort(
      selected.row,
      header.seed,
      header.content,
      plan.version,
      1920000,
      selected,
    )) {
      if (current.done) throw Error('COHORT_TRUNCATED')
      if (!current.value.equals(Buffer.from(JSON.stringify(expected))))
        throw Error('COHORT_REPLAY_MISMATCH')
      fileHash.update(current.value).update('\n')
      if (report && expected.kind === 'manifest')
        firstProducer = expected.application.allowedProducerEpochs[0]!.producer
      if (report && expected.kind === 'offered') {
        const e = expected.envelope
        actors.add(e.producer)
        lanes.add(e.producer + '/' + e.streamId)
        if (e.producer === firstProducer) firstProducerEvents++
        if (expected.cohort === 'warmup') warmup++
        else steady++
        if ('injection' in expected)
          injections.set(
            expected.injection,
            (injections.get(expected.injection) ?? 0) + 1,
          )
      }
      if (expected.kind === 'preloaded') boundary!.append(expected.envelope)
      if (expected.kind === 'complete') {
        offered = expected.offered
        offeredRowsSha256 = expected.offeredRowsSha256
      }
      if (expected.kind === 'preload-complete')
        preload = {
          preloaded: expected.preloaded,
          preloadedRowsSha256: expected.preloadedRowsSha256,
        }
      current = await input.next()
    }
    if (!current.done) throw Error('COHORT_TRAILING_ROWS')
    return {
      scenario: selected.scenarioId,
      seed: header.seed,
      content: header.content,
      ...(preload ?? { offered, offeredRowsSha256 }),
      fileSha256: fileHash.digest('hex'),
      freezeSha256: plan.freezeSha256,
      ...(report && !preload
        ? {
            warmup,
            steady,
            producers: actors.size,
            lanes: lanes.size,
            firstProducerEvents,
            injections: Object.fromEntries(
              [...injections].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
            ),
          }
        : {}),
      ...(boundary
        ? { boundary: boundary.finish(selected.boundary!, plan.presets) }
        : {}),
    }
  } finally {
    await input.return(undefined)
  }
}
