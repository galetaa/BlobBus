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

export async function verifyCohort(path: string) {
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
      row = plan.core.find((r) => r.id === header.scenario)
    if (
      !row ||
      typeof header.seed !== 'number' ||
      !Object.values(plan.seeds).flat().includes(header.seed) ||
      (header.content !== 'pseudorandom' && header.content !== 'zero80')
    )
      throw Error('INVALID_COHORT_HEADER')
    const fileHash = createHash('sha256')
    let offered = 0,
      offeredRowsSha256 = ''
    for await (const expected of cohort(
      row,
      header.seed,
      header.content,
      plan.version,
    )) {
      if (current.done) throw Error('COHORT_TRUNCATED')
      if (!current.value.equals(Buffer.from(JSON.stringify(expected))))
        throw Error('COHORT_REPLAY_MISMATCH')
      fileHash.update(current.value).update('\n')
      if (expected.kind === 'complete') {
        offered = expected.offered
        offeredRowsSha256 = expected.offeredRowsSha256
      }
      current = await input.next()
    }
    if (!current.done) throw Error('COHORT_TRAILING_ROWS')
    return {
      scenario: row.id,
      seed: header.seed,
      content: header.content,
      offered,
      offeredRowsSha256,
      fileSha256: fileHash.digest('hex'),
      freezeSha256: plan.freezeSha256,
    }
  } finally {
    await input.return(undefined)
  }
}
