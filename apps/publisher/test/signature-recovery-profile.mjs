// Diagnostic for the signature recovery portion of T-NFR-002. Run directly with node.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import {
  Worker,
  isMainThread,
  parentPort,
  workerData,
} from 'node:worker_threads'
import { numberToHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { matchesProducer } from '@blobbus/protocol'

async function verify(rows) {
  return Promise.all(
    rows.map(({ digest, signature, producer }) =>
      matchesProducer(digest, signature, producer),
    ),
  )
}

async function ask(worker, rows) {
  const answer = once(worker, 'message')
  worker.postMessage(rows)
  return (await answer)[0]
}

async function measure(rows, workers) {
  const pool = []
  try {
    const started = performance.now()
    for (let i = 0; i < workers; i++) {
      const worker = new Worker(new globalThis.URL(import.meta.url), {
        workerData: rows.slice(0, 3),
      })
      pool.push(worker)
      assert.equal((await once(worker, 'message'))[0], 'ready')
    }
    const startupMs = performance.now() - started
    const rawMs = []
    for (let i = 0; i <= 12; i++) {
      const start = performance.now()
      const answers = workers
        ? (
            await Promise.all(
              pool.map((worker, index) =>
                ask(
                  worker,
                  rows.slice(
                    Math.floor((index * rows.length) / workers),
                    Math.floor(((index + 1) * rows.length) / workers),
                  ),
                ),
              ),
            )
          ).flat()
        : await verify(rows)
      const elapsed = performance.now() - start
      assert.deepEqual(
        answers,
        rows.map((row) => row.expected),
      )
      if (i > 0) rawMs.push(elapsed)
    }
    const ordered = rawMs.toSorted((a, b) => a - b)
    return {
      workers,
      startupMs,
      rawMs,
      p50Ms: ordered[5],
      maximumMs: ordered.at(-1),
    }
  } finally {
    await Promise.all(pool.map((worker) => worker.terminate()))
  }
}

if (!isMainThread) {
  await verify(workerData)
  parentPort.on('message', async (rows) =>
    parentPort.postMessage(await verify(rows)),
  )
  parentPort.postMessage('ready')
} else {
  const output = process.argv[2]
  assert(output, 'provide a fresh output file')
  const hex32 = (n) => numberToHex(n, { size: 32 })
  const accounts = Array.from({ length: 20 }, (_, i) =>
    privateKeyToAccount(hex32(i + 1)),
  )
  const rows = []
  for (let i = 0; i < 76; i++) {
    const signer = accounts[i % accounts.length]
    const digest = hex32(1000 + i)
    const expected = i % 7 !== 0
    const producer = (
      expected ? signer : accounts[(i + 1) % accounts.length]
    ).address.toLowerCase()
    rows.push({
      digest,
      signature: await signer.sign({ hash: digest }),
      producer,
      expected,
    })
  }
  const measurements = []
  for (const workers of [0, 2, 3, 4])
    measurements.push(await measure(rows, workers))
  const result = {
    operation: 'matchesProducer',
    node: process.version,
    availableCpus: availableParallelism(),
    cpuAffinity: /^Cpus_allowed_list:\s*(.+)$/m.exec(
      readFileSync('/proc/self/status', 'utf8'),
    )[1],
    syntheticDigests: rows.length,
    producers: accounts.length,
    expectedRejected: rows.filter((r) => !r.expected).length,
    warmupRounds: 1,
    measuredRounds: 12,
    measurements,
  }
  writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
}
