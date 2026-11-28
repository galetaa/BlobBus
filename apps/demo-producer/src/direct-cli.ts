import { z } from 'zod'
import { privateKeyToAccount } from 'viem/accounts'
import { PublisherClient } from '@blobbus/sdk'
import { ReaderEventClient } from '@blobbus/sdk/reader-event'
import {
  DirectJournal,
  DirectPublisher,
  provisionDirect,
  directPolicy,
} from '@blobbus/sdk/direct'
import { qualifiedSources } from '@blobbus/chain'
import {
  address,
  bytes32,
  signature65,
  uint256,
  uint64,
  MAX_RECORDS,
} from '@blobbus/protocol'
import { parseExactJson } from '@blobbus/config'
import { readApplication, readBounded } from '@blobbus/config/files'
import { openProducer } from './database.js'
import { ProducerStore } from './store.js'

const env = (name: string) => {
  const v = process.env[name]
  if (!v) throw new Error('MISSING_CONFIGURATION')
  return v
}
const jsonFile = (name: string) =>
  parseExactJson(readBounded(env(name), 65536), 65536)
const quantity = z.string().transform(uint256),
  price = quantity.transform(BigInt)
const settings = z.strictObject({
  payer: z.string().transform(address),
  upstreamPayer: z.string().transform(address),
  initialNonce: z.string().transform(uint64),
  totalWei: quantity,
  policy: directPolicy,
  fees: z.strictObject({
    maxFeePerGas: price,
    maxPriorityFeePerGas: price,
    maxFeePerBlobGas: price,
    maxGasLimit: price,
    gasMarginBps: price,
  }),
})
const command = z.strictObject({
  operationId: z.uuid(),
  mode: z.enum(['MANUAL', 'AUTOMATIC']),
  reason: z.enum(['PUBLISHER_UNAVAILABLE', 'DISPATCH_DELAY']),
  eventIds: z.array(z.string().transform(bytes32)).min(1).max(MAX_RECORDS),
})
async function main() {
  const action = z
    .enum(['provision', 'prepare', 'submit', 'reconcile', 'replace'])
    .parse(process.argv[2])
  const manifest = readApplication(
    env('BB_APP_MANIFEST_FILE'),
    env('BB_APP_MANIFEST_SHA256'),
    process.env.BB_SCHEMA_DIR ?? env('BB_SCHEMAS_DIR'),
  )
  const config = settings.parse(jsonFile('BB_DIRECT_SETTINGS_FILE'))
  if (
    manifest.lanes.some((l) => l.producer === config.payer) ||
    config.payer === config.upstreamPayer
  )
    throw new Error('DIRECT_SIGNER_NOT_SEPARATE')
  const path = env('BB_DIRECT_DB_FILE')
  if (action === 'provision') {
    provisionDirect(path, {
      ...config,
      chainId: String(manifest.domain.chainId),
      registry: address(manifest.domain.verifyingContract.toLowerCase()),
      appId: manifest.appId,
    })
    return { state: 'PROVISIONED', payer: config.payer }
  }
  const journal = new DirectJournal(path)
  try {
    const a = journal.account()
    if (
      a.payer !== config.payer ||
      a.upstream_payer !== config.upstreamPayer ||
      a.total_wei !== config.totalWei ||
      a.initial_nonce !== config.initialNonce
    )
      throw new Error('DIRECT_CONTEXT_MISMATCH')
    const service = new DirectPublisher(
      journal,
      manifest,
      {
        ...qualifiedSources(manifest, env),
        fees: config.fees,
        sign: async (digest) => {
          const key = privateKeyToAccount(
            bytes32(
              readBounded(env('BB_DIRECT_KEY_FILE'), 128)
                .toString('ascii')
                .trim(),
            ),
          )
          if (key.address.toLowerCase() !== config.payer)
            throw new Error('DIRECT_SIGNER_MISMATCH')
          return signature65(await key.sign({ hash: digest }))
        },
      },
      {
        getStatus: (id) =>
          new PublisherClient(
            env('BB_PUBLISHER_ORIGIN'),
            readBounded(env('BB_PUBLISHER_CREDENTIAL_FILE'), 1024)
              .toString('ascii')
              .trim(),
            manifest,
          ).getStatus(id),
      },
      {
        get: (id) =>
          new ReaderEventClient(
            env('BB_READER_ORIGIN'),
            readBounded(env('BB_READER_CREDENTIAL_FILE'), 1024)
              .toString('ascii')
              .trim(),
            manifest,
          ).get(id),
      },
    )
    if (action === 'prepare') {
      const c = command.parse(jsonFile('BB_DIRECT_COMMAND_FILE'))
      const local = openProducer(env('BB_PRODUCER_DB_FILE'))
      try {
        const producer = new ProducerStore(local, manifest, {
          pendingSignatureLimit: 1,
          requestedUnitsLimit: 1n,
        })
        return await service.prepare(
          {
            operationId: c.operationId,
            mode: c.mode,
            reason: c.reason,
            events: c.eventIds.map((id) => producer.signedEnvelope(id)),
          },
          config.policy,
        )
      } finally {
        local.close()
      }
    }
    const id = z.uuid().parse(env('BB_DIRECT_FAMILY_ID'))
    if (action === 'reconcile') return await service.reconcile(id)
    if (action === 'replace') {
      const change = z
        .strictObject({
          expectedHash: z.string().transform(bytes32),
          maxFee: quantity,
          tip: quantity,
          blobFee: quantity,
        })
        .parse(jsonFile('BB_DIRECT_COMMAND_FILE'))
      const { expectedHash, ...fees } = change
      return await service.replaceFees(id, expectedHash, fees)
    }
    return await service.submitPrepared(id)
  } finally {
    journal.close()
  }
}
main()
  .then((v) => console.log(JSON.stringify(v)))
  .catch((e) => {
    console.error(
      e instanceof Error && /^[A-Z_]{1,80}$/.test(e.message)
        ? e.message
        : 'DIRECT_COMMAND_FAILED',
    )
    process.exitCode = 1
  })
