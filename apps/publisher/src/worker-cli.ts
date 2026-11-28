import { ArrivalObserver } from './arrival-observer.js'
import type { AdmissionPolicy } from './policy.js'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { privateKeyToAccount } from 'viem/accounts'
import { z } from 'zod'
import type { Pool } from 'pg'
import { parseExactJson, type ApplicationManifest } from '@blobbus/config'
import { readBounded } from '@blobbus/config/files'
import { address, bytes32, signature65, uint256 } from '@blobbus/protocol'
import { qualifiedSources } from '@blobbus/chain'
import { claimSender, renewSender, dbHex } from './sender-account.js'
import { DispatchStore } from './dispatch-store.js'
import { dispatchTick } from './dispatch-worker.js'
import { prepareReplacement } from './replacement.js'
import { reconcileFamily } from './reconciliation.js'

const u256 = z.string().transform((v) => BigInt(uint256(v)))
const feeConfig = z.strictObject({
  relayCheckpoints: z.boolean().default(false),
  requiredTransport: z.enum(['CALLDATA', 'BLOB']).optional(),
  maxFeePerGas: u256,
  maxPriorityFeePerGas: u256,
  maxFeePerBlobGas: u256,
  maxGasLimit: u256,
  gasMarginBps: u256,
})
function configuredNetwork(
  manifest: ApplicationManifest,
  env: (name: string) => string,
) {
  const account = privateKeyToAccount(
    bytes32(
      readBounded(env('BB_PAYER_KEY_FILE'), 128).toString('ascii').trim(),
    ),
  )
  const { requiredTransport, relayCheckpoints, ...fees } = feeConfig.parse(
    parseExactJson(readBounded(env('BB_DISPATCH_FEES_FILE'), 8192), 8192),
  )
  return {
    ...qualifiedSources(manifest, env),
    payer: address(account.address.toLowerCase()),
    fees,
    relayCheckpoints,
    requiredTransport,
    sign: async (digest: ReturnType<typeof bytes32>) =>
      signature65(await account.sign({ hash: digest })),
  }
}
export async function runDispatch(
  db: Pool,
  ctx: string,
  manifest: ApplicationManifest,
  config: AdmissionPolicy,
  action: string,
  env: (name: string) => string,
) {
  const observer =
    config.policy.scheduler?.algorithm === 'blobbus_v1'
      ? new ArrivalObserver(db, ctx)
      : undefined
  const network = {
      ...(observer
        ? { adaptive: { observer, globalCap: config.policy.globalCap } }
        : {}),
      ...configuredNetwork(manifest, env),
      ...(config.policy.scheduler
        ? { fairWeights: config.policy.scheduler.weights }
        : {}),
    },
    accountId = z.uuid().parse(env('BB_SIGNER_ACCOUNT_ID'))
  const {
    rows: [a],
  } = await db.query(
    `SELECT a.address,a.chain_id FROM publisher.signer_accounts a JOIN publisher.sender_budgets b ON b.account_id=a.id
    WHERE a.id=$1 AND b.context_id=$2`,
    [accountId, ctx],
  )
  if (
    !a ||
    dbHex(a.address) !== network.payer ||
    BigInt(a.chain_id) !== manifest.domain.chainId
  )
    throw new Error('SENDER_CONFIGURATION_MISMATCH')
  const worker = randomUUID(),
    store = new DispatchStore(db, ctx, manifest, config.digest)
  let stopping = false
  const stop = () => {
    stopping = true
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  try {
    do {
      const started = Date.now()
      observer?.startTick()
      const lease = await claimSender(db, accountId, worker)
      if (lease) {
        const timer = setInterval(() => {
          void renewSender(db, lease).catch(() => {
            /* All mutation paths also verify the fence. */
          })
        }, 5000)
        try {
          if (observer) await observer.connect()
          if (action === 'replace-fees') {
            await network.checkDeployment()
            const family = z.uuid().parse(env('BB_FAMILY_ID'))
            const observed = await reconcileFamily(
              db,
              ctx,
              lease,
              family,
              network.rpc,
            )
            if (
              observed.state !== 'SUBMITTED' ||
              !observed.attemptId ||
              !observed.revision
            )
              throw new Error('REPLACEMENT_STALE')
            const balance = z
              .string()
              .regex(/^0x[0-9a-f]+$/)
              .parse(
                await network.rpc('eth_getBalance', [network.payer, 'latest']),
              )
            const id = await prepareReplacement(
              db,
              ctx,
              lease,
              family,
              { id: observed.attemptId, revision: observed.revision },
              network.fees,
              BigInt(balance),
              BigInt(uint256(env('BB_REPLACEMENT_MAX_WEI'))),
            )
            console.log(
              JSON.stringify({
                state: 'PREPARED',
                familyId: family,
                attemptId: id,
              }),
            )
          } else
            console.log(
              JSON.stringify(await dispatchTick(store, lease, network)),
            )
        } catch (error) {
          if (action !== 'dispatch-worker') throw error
          console.error(
            error instanceof Error && /^[A-Z_]{1,80}$/.test(error.message)
              ? error.message
              : 'DISPATCH_UNAVAILABLE',
          )
        } finally {
          clearInterval(timer)
          await db.query(
            'UPDATE publisher.signer_accounts SET lease_owner=NULL,lease_until=NULL WHERE id=$1 AND lease_owner=$2 AND fencing_token=$3',
            [accountId, worker, lease.token],
          )
        }
      } else if (action !== 'dispatch-worker') throw new Error('LEASE_BUSY')
      if (action === 'dispatch-worker' && !stopping) {
        const delay = Math.max(0, 1000 - (Date.now() - started))
        if (observer) await observer.sleep(delay)
        else await sleep(delay)
      }
    } while (action === 'dispatch-worker' && !stopping)
  } finally {
    observer?.close()
    process.removeListener('SIGTERM', stop)
    process.removeListener('SIGINT', stop)
  }
}
