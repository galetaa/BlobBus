// Public, deterministic test identities for offline vectors and disposable loopback devnets only.
import { createHash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { privateKeyToAccount } from 'viem/accounts'
import { getAddress, keccak256, stringToHex } from 'viem'
const base = JSON.parse(
  readFileSync(
    new URL('../../../fixtures/gpu-v1/application.json', import.meta.url),
  ),
)
const publicSigners = [1, 2, 3].map((i) =>
  privateKeyToAccount('0x' + String(i).padStart(64, '0')),
)
const word = (s) => keccak256(stringToHex(s))
const stream = [
  word('gpu-acceptance-stream-A'),
  word('gpu-acceptance-stream-B'),
]
export function fixtureManifest(
  chainId = base.chainId,
  registry = base.registry,
) {
  return {
    ...base,
    chainId,
    registry: registry.toLowerCase(),
    allowedProducerEpochs: publicSigners.flatMap((a) =>
      stream.map((streamId) => ({
        producer: a.address.toLowerCase(),
        producerEpoch: '0',
        streamId,
        serviceClasses: [2],
      })),
    ),
  }
}
export function fixtureCommands() {
  const rows = []
  for (let seq = 1; seq <= 10; seq++)
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < 2; j++) {
        const index = rows.length + 1,
          jobId = 'job-' + i + '-' + j + '-' + Math.floor((seq - 1) / 3),
          executorId = 'gpu-' + i,
          eventType = ((seq - 1) % 3) + 1,
          created = 1700000000000n + BigInt(index)
        const payload = { jobId, executorId }
        if (eventType === 1)
          Object.assign(payload, {
            taskDigest: word('task:' + jobId),
            requestedUnits: '1',
          })
        if (eventType === 2)
          Object.assign(payload, { startedAtMs: String(created) })
        if (eventType === 3)
          Object.assign(payload, {
            resultDigest: word('result:' + jobId),
            finishedAtMs: String(created),
            consumedUnits: '1',
          })
        rows.push({
          created,
          cmd: {
            commandKey:
              '80000000-0000-4000-8000-' + String(index).padStart(12, '0'),
            producer: publicSigners[i].address.toLowerCase(),
            producerEpoch: '0',
            streamId: stream[j],
            serviceClass: 2,
            eventType,
            payload,
          },
        })
      }
  return rows
}
export function signFixture(address, hash) {
  const a = publicSigners.find((a) => a.address === getAddress(address))
  if (!a) throw Error('Unknown fixture producer')
  return a.sign({ hash })
}
export const businessColumns =
  'job_id,executor_id,state,task_digest,requested_units,started_at_ms,finished_at_ms,result_digest,consumed_units,error_code'
export function expectedProjection() {
  const rows = []
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 2; j++)
      for (let k = 0; k < 4; k++) {
        const id = 'job-' + i + '-' + j + '-' + k,
          done = k < 3,
          origin = 1700000000000n + BigInt(18 * k + i * 2 + j + 1)
        rows.push([
          id,
          'gpu-' + i,
          done ? 'COMPLETED' : 'CREATED',
          word('task:' + id),
          '1',
          done ? String(origin + 6n) : null,
          done ? String(origin + 12n) : null,
          done ? word('result:' + id) : null,
          done ? '1' : null,
          null,
        ])
      }
  return rows
}
export const projectionDigest = (rows) =>
  createHash('sha256')
    .update(Buffer.from(JSON.stringify(rows)))
    .digest('hex')
