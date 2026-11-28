import { readFileSync } from 'node:fs'
import { hexToBytes } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  hashEvent,
  hashPayload,
  address,
  bytes32,
  type VerifiedRecord,
} from '@blobbus/protocol'
import {
  loadApplicationManifest,
  publishEventSchema,
  verifyEnvelope,
  sha256Hex,
} from '@blobbus/config'
import { registryBatch } from '@blobbus/chain'
import { pragueInput } from './gas.js'

type ReadInput = (path: string) => Buffer
function verifyCalibrationInputs(): ReadInput {
  const files = new Map<string, Buffer>()
  const list = readFileSync(
    new URL('../protocol/calibration.sha256', import.meta.url),
  )
  if (
    sha256Hex(list) !==
    '35d270e004b2d09e3464b0c1033ba0fb6fb614dc185902e21785cf728aa9ca98'
  )
    throw Error('CALIBRATION_INDEX_CHANGED')
  for (const entry of list.toString('utf8').trimEnd().split('\n')) {
    const [pin, name] = entry.split('  ')
    const bytes = readFileSync(new URL('../../../' + name, import.meta.url))
    if (sha256Hex(bytes) !== pin) throw Error('CALIBRATION_INPUT_CHANGED')
    files.set(name!, bytes)
  }
  return (path: string) => {
    const bytes = files.get(path)
    if (!bytes) throw Error('UNKNOWN_CALIBRATION_INPUT')
    return bytes
  }
}
interface Specimen {
  chain: string
  registry: string
  one: boolean
  genesis: string
  rows: {
    id: string
    hash: string
    tx: string
    kind: 'BLOB' | 'CALLDATA'
    actual: string
    estimate?: string
    eventIds: string[]
    status: 'INCLUDED' | 'FINALIZED'
  }[]
}
// Rebuild the signed BB-1 corpus under each historical deployment domain.
// The public fixture account labels are independent of the actual payer EOA.
async function restored(s: Specimen, read: ReadInput) {
  const dir = s.one ? 'gpu-v1' : 'gpu-acceptance'
  const base = JSON.parse(
    read('fixtures/' + dir + '/application.json').toString(),
  )
  const registry = address(s.registry.toLowerCase())
  const app = Buffer.from(
    JSON.stringify({ ...base, chainId: s.chain, registry }),
  )
  const schemas = new Map<string, Buffer>()
  for (const ref of base.schemas)
    schemas.set(ref.file, read('packages/config/schemas/' + ref.file))
  const manifest = loadApplicationManifest(app, sha256Hex(app), schemas)
  const original = JSON.parse(
    read(
      'fixtures/' + dir + '/' + (s.one ? 'event.json' : 'events.json'),
    ).toString(),
  )
  const accounts = [1, 2, 3].map((i) =>
    privateKeyToAccount(bytes32('0x' + String(i).padStart(64, '0'))),
  )
  const heads = new Map<string, ReturnType<typeof bytes32>>(),
    records = new Map<string, VerifiedRecord>()
  for (const raw of s.one ? [original] : original) {
    const e = publishEventSchema.parse(raw)
    const lane = [e.producer, e.producerEpoch, e.streamId].join('/')
    const previousEventId = heads.get(lane) ?? bytes32('0x' + '00'.repeat(32))
    const digest = hashEvent(manifest.domain, {
      ...e,
      previousEventId,
      sequence: BigInt(e.sequence),
      producerEpoch: BigInt(e.producerEpoch),
      createdAtMs: BigInt(e.createdAtMs),
      payloadHash: hashPayload(hexToBytes(e.payload)),
    })
    const account = accounts.find((a) => a.address.toLowerCase() === e.producer)
    if (!account) throw Error('UNKNOWN_PUBLIC_FIXTURE_PRODUCER')
    const signed = await verifyEnvelope(
      {
        ...e,
        chainId: s.chain,
        registry,
        previousEventId,
        expectedEventId: digest,
        signature: await account.sign({ hash: digest }),
      },
      manifest,
    )
    if (!signed.valid) throw Error('RESTORED_SIGNATURE_INVALID')
    heads.set(lane, digest)
    records.set(digest, signed.event)
  }
  return records
}
interface Occurrence {
  tx_hash: string
  event_id: string
  record_index: number
}
function ordered(records: Occurrence[], tx: string) {
  return records
    .filter((o) => '0x' + o.tx_hash === tx)
    .sort((a, b) => a.record_index - b.record_index)
    .map((o, i) => {
      if (o.record_index !== i) throw Error('RECORD_INDEX_MISMATCH')
      return '0x' + o.event_id
    })
}
function inputs(read: ReadInput): Specimen[] {
  const source = (name: string) =>
    JSON.parse(read('infra/evidence/' + name + '.json').toString())
  const a = source('registry-batches-electra'),
    b = source('a3-electra'),
    c = source('direct-fallback-electra')
  return [
    {
      chain: a.chainId,
      registry: a.registry,
      one: true,
      genesis: a.genesis,
      rows: a.steps.map(
        (r: {
          transport: 'BLOB' | 'CALLDATA'
          hash: string
          gasUsed: string
          estimate: {
            calldata: { gasEstimate: string }
            blob: { gasEstimate: string }
          }
        }) => ({
          id: 'registry-single',
          kind: r.transport,
          hash: a.batchHash,
          tx: r.hash,
          actual: r.gasUsed,
          estimate: (r.transport === 'BLOB'
            ? r.estimate.blob
            : r.estimate.calldata
          ).gasEstimate,
          status: 'INCLUDED',
          eventIds: [a.eventId],
        }),
      ),
    },
    {
      chain: b.first.chainId,
      registry: b.first.registry,
      one: false,
      genesis: b.first.genesis,
      rows: b.receipts.map(
        (r: { type: string; hash: string; gasUsed: string }) => {
          const body = r.type === '0x3' ? b.first : b.second
          const tx = body.transactions.find(
            (v: { tx_hash: string }) => '0x' + v.tx_hash === r.hash,
          )
          if (!tx) throw Error('RECEIPT_MISMATCH')
          return {
            id: 'a3-duplicate',
            kind: tx.transport,
            hash: '0x' + tx.batch_hash,
            tx: r.hash,
            actual: r.gasUsed,
            status: 'FINALIZED',
            eventIds: ordered(b.replay.occurrences, r.hash),
          }
        },
      ),
    },
    {
      chain: c.publisher.chainId,
      registry: c.publisher.registry,
      one: false,
      genesis: c.publisher.genesis,
      rows: c.receipts.map((r: { txHash: string; gasUsed: string }) => {
        const tx = c.consumer.publications.find(
          (v: { tx_hash: string }) => '0x' + v.tx_hash === r.txHash,
        )
        if (!tx) throw Error('RECEIPT_MISMATCH')
        return {
          id: 'late-publisher',
          kind: tx.transport,
          hash: '0x' + tx.batch_hash,
          tx: r.txHash,
          actual: r.gasUsed,
          status: 'FINALIZED',
          eventIds: ordered(
            [...c.consumer.events, ...c.consumer.directOccurrences],
            r.txHash,
          ),
        }
      }),
    },
  ]
}
export async function calibration() {
  const read = verifyCalibrationInputs()
  const cases = []
  for (const s of inputs(read)) {
    const restoredRecords = await restored(s, read)
    for (const r of s.rows) {
      const records = r.eventIds.map((id) => {
        const record = restoredRecords.get(id)
        if (!record) throw Error('RESTORED_EVENT_ID_MISMATCH')
        return record
      })
      const batch = registryBatch(records[0]!.context, records)
      if (batch.hash !== r.hash) throw Error('RESTORED_BATCH_HASH_MISMATCH')
      const input = r.kind === 'BLOB' ? batch.blobCalldata : batch.calldata
      const metrics = pragueInput(input)
      cases.push({
        source: r.id,
        genesis: s.genesis,
        status: r.status,
        transport: r.kind,
        txHash: r.tx,
        batchHash: batch.hash,
        records: records.length,
        abiBytes: batch.byteLength,
        callDataSha256: sha256Hex(hexToBytes(input)),
        zeroBytes: metrics.zero,
        nonzeroBytes: metrics.nonzero,
        intrinsicGas: String(metrics.intrinsic),
        floorGas: String(metrics.floor),
        receiptGas: String(BigInt(r.actual)),
        ...(r.estimate ? { rpcEstimatedGas: r.estimate } : {}),
      })
    }
  }
  const training = cases.find(
    (r) => r.source === 'registry-single' && r.transport === 'BLOB',
  )!
  const fixed = BigInt(training.receiptGas) - BigInt(training.intrinsicGas)
  if (BigInt(training.receiptGas) <= BigInt(training.floorGas) || fixed < 0n)
    throw Error('UNIDENTIFIABLE_BLOB_EXECUTION')
  const comparisons = cases.map((r) => {
    const floor = BigInt(r.floorGas),
      withExecution = BigInt(r.intrinsicGas) + fixed
    const predicted =
      r.transport === 'CALLDATA'
        ? floor
        : withExecution > floor
          ? withExecution
          : floor
    return {
      ...r,
      role: r === training ? 'fit' : 'check',
      modeledGas: String(predicted),
      errorGas: String(predicted - BigInt(r.receiptGas)),
    }
  })
  return {
    profile: 'BB1_DIRECT_PRAGUE_SUCCESS_EMPTY_ACCESS_LIST',
    source: 'private-electra-receipts',
    blobExecutionGas: String(fixed),
    comparisons,
  }
}

export async function directFixturePayloadLengths() {
  const read = verifyCalibrationInputs()
  const s = inputs(read).find((v) =>
    v.rows.some((r) => r.id === 'late-publisher'),
  )!
  const records = await restored(s, read)
  return new Map(
    [...records.values()].map((r) => [
      r.eventId,
      (r.record.payload.length - 2) / 2,
    ]),
  )
}
