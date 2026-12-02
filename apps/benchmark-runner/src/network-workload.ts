import { createHash } from 'node:crypto'
import { hexToBytes } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { loadApplicationManifest, publishEventSchema, sha256Hex } from '@blobbus/config'
import { address, bytes32, hashEvent, hashPayload } from '@blobbus/protocol'
import { cohort } from './cohort.js'
import { study } from './plan.js'
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]))
  return value
}
const comparisonJson = (value: unknown) => JSON.stringify(canonical(value))

// These signer identities are public frozen fixture keys. They authorize only
// the generated private-network application, never a user's existing producer.
function publicFixtureAccount(index: number) {
  return privateKeyToAccount(bytes32('0x' + createHash('sha256').update('BlobBus public research fixture signer v1/' + index).digest('hex')))
}
export async function prepareNetworkWorkload(scenario: string, seed: number, chainId: string, registry: string) {
  const plan = study(), selected = plan.offeredScenario(scenario)
  if (!selected || selected.boundary || !plan.seeds['held-out'].includes(seed) || !/^[1-9][0-9]*$/.test(chainId) || chainId === '1')
    throw Error('INVALID_PRIVATE_NETWORK_WORKLOAD')
  const targetRegistry = address(registry), entries: { offerAtMs: number; envelope: ReturnType<typeof publishEventSchema.parse>; injection?: string }[] = []
  let application: Record<string, unknown> | undefined, schema = '', sourceDigest = ''
  for await (const entry of cohort(selected.row, seed, 'pseudorandom', plan.version, 1920000, selected)) {
    if (entry.kind === 'manifest') {
      application = { ...entry.application, chainId, registry: targetRegistry }
      schema = entry.schemaFileUtf8
    } else if (entry.kind === 'offered') {
      entries.push({ offerAtMs: entry.offeredAtMs, envelope: publishEventSchema.parse(entry.envelope),
        ...('injection' in entry ? { injection: String(entry.injection) } : {}) })
    } else if (entry.kind === 'complete') sourceDigest = entry.offeredRowsSha256
  }
  if (!application || !schema || !sourceDigest) throw Error('NETWORK_SOURCE_COHORT_INCOMPLETE')
  const applicationBytes = Buffer.from(comparisonJson(application) + '\n')
  const manifest = loadApplicationManifest(applicationBytes, sha256Hex(applicationBytes), new Map([['BenchmarkOctets.v1.json', Buffer.from(schema)]]))
  const accounts = new Map(Array.from({ length: selected.row.producerCount ?? 20 }, (_, i) => {
    const account = publicFixtureAccount(i)
    return [account.address.toLowerCase(), account] as const
  }))
  const unique = [...new Map(entries.map(e => [e.envelope.expectedEventId!, e.envelope])).values()]
    .sort((a, b) => a.producer.localeCompare(b.producer) || a.streamId.localeCompare(b.streamId)
      || (BigInt(a.sequence) < BigInt(b.sequence) ? -1 : BigInt(a.sequence) > BigInt(b.sequence) ? 1 : a.expectedEventId!.localeCompare(b.expectedEventId!)))
  const converted = new Map<string, ReturnType<typeof publishEventSchema.parse>>()
  const zero = '0x' + '0'.repeat(64)
  for (const original of unique) {
    const previousEventId = original.previousEventId === zero ? bytes32(zero) : converted.get(original.previousEventId)?.expectedEventId
    if (!previousEventId) throw Error('NETWORK_SOURCE_PREDECESSOR_MISSING')
    const fields = { ...original, chainId, registry: targetRegistry, previousEventId,
      sequence: BigInt(original.sequence), producerEpoch: BigInt(original.producerEpoch), createdAtMs: BigInt(original.createdAtMs),
      payloadHash: hashPayload(hexToBytes(original.payload)) }
    const eventId = hashEvent(manifest.domain, fields), account = accounts.get(original.producer)
    if (!account) throw Error('UNKNOWN_PUBLIC_FIXTURE_SIGNER')
    const signature = /^0x0{130}$/.test(original.signature) ? original.signature : await account.sign({ hash: eventId })
    converted.set(original.expectedEventId!, publishEventSchema.parse({ ...original, chainId, registry: targetRegistry, previousEventId, expectedEventId: eventId, signature }))
  }
  const workload = { version: 'network-workload-v1', seed: String(seed), durationMs: 1920000, warmupMs: 120000,
    research: { version: 'bb1-network-workload-v1', scenario, designSha256: plan.freezeSha256,
      sourceOfferedRowsSha256: sourceDigest, signingDomain: 'public-test-fixture-rebound-to-private-network' },
    events: entries.map(e => ({ offerAtMs: e.offerAtMs, envelope: converted.get(e.envelope.expectedEventId!), ...(e.injection ? { injection: e.injection } : {}) })) }
  return { application, applicationBytes, applicationSha256: sha256Hex(applicationBytes), workload,
    workloadBytes: Buffer.from(comparisonJson(workload) + '\n'), schema,
    provenance: { version: 'bb1-network-workload-provenance-v1', scenario, seed, designSha256: plan.freezeSha256,
      sourceOfferedRowsSha256: sourceDigest, offers: entries.length, uniqueEvents: converted.size,
      mutations: Object.fromEntries(['INVALID_SIGNATURE','DUPLICATE','AUTHORIZED_CONFLICT','MAX_PAYLOAD','RELEASE_WITHHELD']
        .map(kind => [kind, entries.filter(e => e.injection === kind).length])),
      limitation: 'Private-network fixture inputs only. This file does not contain observed publication, cost, finality or consumer application.' } }
}
