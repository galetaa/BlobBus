// Node-only backend for already selected, bounded records. Workers receive
// only digests, signatures and expected addresses. Policy stays with the caller.
import { Worker } from 'node:worker_threads'
import { availableParallelism } from 'node:os'
import { MAX_RECORDS, type BatchContext, type RawRecord } from '@blobbus/protocol'
import type { matchesProducer } from '@blobbus/protocol'
import {
  prepareRecord,
  finishRecord,
  verifyRecord,
  type RecordPolicy,
} from '#record'

type Tuple = Parameters<typeof matchesProducer>

class RecoveryThread {
  private worker: Worker | undefined
  private pending:
    | {
        count: number
        resolve: (results: boolean[]) => void
        reject: (error: Error) => void
      }
    | undefined

  private start() {
    const worker = new Worker(
      new URL('./recovery-worker.js', import.meta.url),
      { execArgv: [], env: {} },
    )
    this.worker = worker
    const fail = () => {
      if (this.worker !== worker) return
      this.worker = undefined
      this.pending?.reject(new Error('SIGNATURE_WORKER_UNAVAILABLE'))
      this.pending = undefined
    }
    worker.on('error', fail)
    worker.on('exit', fail)
    worker.on('message', (values: unknown) => {
      const pending = this.pending
      if (worker !== this.worker || !pending) return
      this.pending = undefined
      if (
        !Array.isArray(values) ||
        values.length !== pending.count ||
        !values.every((v) => typeof v === 'boolean')
      ) {
        pending.reject(new Error('INVALID_RECOVERY_RESPONSE'))
        return
      }
      pending.resolve(values)
    })
    return worker
  }

  async check(tuples: Tuple[]) {
    if (this.pending) throw new Error('SIGNATURE_WORKER_BUSY')
    const worker = this.worker ?? this.start()
    return new Promise<boolean[]>((resolve, reject) => {
      this.pending = { count: tuples.length, resolve, reject }
      try {
        worker.postMessage(tuples)
      } catch (error) {
        this.pending = undefined
        reject(error)
      }
    })
  }

  async close() {
    const worker = this.worker
    this.worker = undefined
    this.pending?.reject(new Error('SIGNATURE_WORKER_CLOSED'))
    this.pending = undefined
    if (worker) await worker.terminate()
  }
}

export class RecordVerificationPool {
  readonly #threads: RecoveryThread[]
  #busy = false
  #closed = false
  #starting?: Promise<void>

  constructor(count = Math.min(3, Math.max(0, availableParallelism() - 1))) {
    if (!Number.isInteger(count) || count < 0 || count > 3)
      throw new RangeError('INVALID_RECOVERY_THREAD_COUNT')
    this.#threads = Array.from({ length: count }, () => new RecoveryThread())
  }

  get threadCount() {
    return this.#threads.length
  }

  async start(): Promise<void> {
    if (this.#closed) throw new Error('SIGNATURE_POOL_CLOSED')
    if (!this.#starting && !this.#busy) {
      this.#starting = Promise.all(
        this.#threads.map((thread) => thread.check([])),
      ).then(() => {})
    }
    await this.#starting
  }

  static async verify(
    pool: RecordVerificationPool,
    context: BatchContext,
    records: readonly RawRecord[],
    policy: RecordPolicy,
  ) {
    return pool.#verify(context, records, policy)
  }

  async #verify(
    context: BatchContext,
    records: readonly RawRecord[],
    policy: RecordPolicy,
  ) {
    if (this.#closed) throw new Error('SIGNATURE_POOL_CLOSED')
    if (!records.length || records.length > MAX_RECORDS)
      throw new RangeError('INVALID_RECORD_COUNT')
    if (this.#busy || !this.#threads.length || records.length < 8) {
      return Promise.all(
        records.map((record) => verifyRecord(context, record, policy)),
      )
    }
    this.#busy = true
    try {
      const checks = records.map((record) => prepareRecord(context, record))
      const tuples: Tuple[] = checks.map(({ eventId, record, fields }) => [
        eventId,
        record.signature,
        fields.producer,
      ])
      await this.#starting
      if (this.#closed) throw new Error('SIGNATURE_POOL_CLOSED')
      const size = Math.ceil(tuples.length / this.#threads.length)
      // Drain every posted request on failure before reusing any thread.
      const groups = await Promise.allSettled(
        this.#threads.map((thread, i) =>
          thread.check(tuples.slice(i * size, (i + 1) * size)),
        ),
      )
      const results = groups.flatMap((group) => {
        if (group.status === 'rejected') throw group.reason
        return group.value
      })
      return checks.map((check, i) =>
        finishRecord(check, policy, results[i] === true),
      )
    } finally {
      this.#busy = false
    }
  }

  async close() {
    this.#closed = true
    await Promise.all(this.#threads.map((thread) => thread.close()))
  }
}
