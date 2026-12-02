import { performance } from 'node:perf_hooks'
import { telemetryFromEnvironment, workerMetrics } from '@blobbus/observability/telemetry'
import { publisherCollector } from '@blobbus/observability/collectors'
import { observeRpc } from '@blobbus/observability/rpc'
import { RecordVerificationPool } from '@blobbus/protocol/node-verifier'
import { ArrivalObserver } from './arrival-observer.js'
import { loadResearchComparator } from './research-comparator.js'
import { loadRuntimePolicy, type AdmissionPolicy } from './policy.js'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { privateKeyToAccount } from 'viem/accounts'
import { z } from 'zod'
import type { Pool } from 'pg'
import { readDispatchFees } from '@blobbus/config/dispatch-fees'
import { workerLifecycle } from '@blobbus/config/worker-lifecycle'
import type { ApplicationManifest } from '@blobbus/config'
import { readBounded } from '@blobbus/config/files'
import { address, bytes32, signature65, uint256 } from '@blobbus/protocol'
import { prepareElectraKzg, qualifiedSources } from '@blobbus/chain'
import { claimSender, renewSender, dbHex } from './sender-account.js'
import { DispatchStore } from './dispatch-store.js'
import { dispatchTick, reconcileSenderStartup } from './dispatch-worker.js'
import { prepareReplacement } from './replacement.js'
import { reconcileFamily } from './reconciliation.js'

function configuredNetwork(
  manifest: ApplicationManifest,
  env: (name: string) => string,
) {
  const account = privateKeyToAccount(
    bytes32(
      readBounded(env('BB_PAYER_KEY_FILE'), 128).toString('ascii').trim(),
    ),
  )
  const { requiredTransport, relayCheckpoints, ...fees } = readDispatchFees(
    env('BB_DISPATCH_FEES_FILE'),
    process.env.BB_DISPATCH_FEES_SHA256,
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
  let observer: ArrivalObserver | undefined
  const telemetry = telemetryFromEnvironment('publisher', publisherCollector(db, ctx))
  const configured = configuredNetwork(manifest, env)
  const researchComparison = loadResearchComparator(env, manifest, configured)
  const observed = observeRpc(telemetry, configured.rpc)
  const network = { ...configured, rpc: observed.rpc }
  const accountId = z.uuid().parse(env('BB_SIGNER_ACCOUNT_ID'))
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
  const worker = randomUUID()
  const lifecycle = workerLifecycle()
  const verificationPool =
    action === 'dispatch-worker' ? new RecordVerificationPool() : undefined
  let startupReconciled = false
  const closeMetrics = await workerMetrics(telemetry)
  try {
    if (verificationPool) {
      prepareElectraKzg()
      await verificationPool.start()
    }
    do {
      if (lifecycle.stopping) break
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
          } else {
            const current = await loadRuntimePolicy(db, ctx, manifest, config)
            const scheduler = current.policy.scheduler
            if (scheduler?.algorithm === 'blobbus_v1') {
              observer ??= new ArrivalObserver(db, ctx)
              await observer.connect()
            } else if (observer) {
              observer.close()
              observer = undefined
            }
            const store = new DispatchStore(db, ctx, manifest, current.digest)
            if (action === 'dispatch-worker' && !startupReconciled) {
              startupReconciled = await reconcileSenderStartup(
                store,
                lease,
                network,
              )
              if (startupReconciled) lifecycle.ready()
            }
            const tickStarted = performance.now()
            try {
              const result = await telemetry.span('scheduler.tick', { app_id: manifest.appId }, () => dispatchTick(store, lease, {
                  ...network,
                  ...(telemetry.enabled ? { onDiscovery: (measurement: { scannedRows: number; candidateEvents: number }) => {
                    telemetry.registry.set('scheduler_scanned_rows', measurement.scannedRows)
                    telemetry.registry.set('scheduler_candidate_events', measurement.candidateEvents)
                  } } : {}),
                  ...(researchComparison ? { researchComparison } : {}),
                  ...(verificationPool ? { verificationPool } : {}),
                  ...(scheduler ? { fairWeights: scheduler.weights } : {}),
                  ...(observer
                    ? {
                        adaptive: {
                          observer,
                          globalCap: current.policy.globalCap,
                        },
                      }
                    : {}),
                }))
              telemetry.worker(result.state)
              console.log(JSON.stringify(result))
            } finally {
              telemetry.registry.observe('scheduler_tick_seconds', Math.max(0, performance.now() - tickStarted) / 1000)
            }
          }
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
      if (action === 'dispatch-worker' && !lifecycle.stopping) {
        const delay = Math.max(0, 1000 - (Date.now() - started))
        if (observer) await observer.sleep(delay)
        else await sleep(delay)
      }
    } while (action === 'dispatch-worker' && !lifecycle.stopping)
  } finally {
    observer?.close()
    lifecycle.close()
    await verificationPool?.close()
    await closeMetrics()
  }
}
