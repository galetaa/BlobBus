import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { parseExactJson } from '@blobbus/config'
import { readDispatchFees } from '@blobbus/config/dispatch-fees'
import { admissionPolicy } from '@blobbus/config/admission-policy'
import { readApplication, readBounded } from '@blobbus/config/files'
import {
  uint64,
  uint256,
  MAX_BATCH_BYTES,
  MAX_PAYLOAD_BYTES,
  MAX_RECORDS,
} from '@blobbus/protocol'
import { qualifiedSources } from '@blobbus/chain/sources'
import { Failure, type Loaded } from './profile.ts'

export function chainEnvironment(
  chain: Exclude<Loaded['config']['chain'], { mode: 'fixture' }>,
  directory: string,
  sourceId: string,
): Record<string, string> {
  return {
    BB_DEPLOYMENT_MANIFEST_FILE: resolve(directory, chain.deployment),
    BB_DEPLOYMENT_MANIFEST_SHA256: chain.sha256,
    BB_EL_URL_FILE: resolve(directory, chain.executionUrlFile),
    BB_CL_URL_FILE: resolve(directory, chain.beaconUrlFile),
    BB_RPC_SOURCE_ID: sourceId,
  }
}
export async function validateProfile({ config, directory }: Loaded) {
  const { application, chain } = config
  let manifest
  try {
    manifest = readApplication(
      resolve(directory, application.manifest),
      application.sha256,
      resolve(directory, application.schemas),
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Failure(4, 'APPLICATION_FILE_UNAVAILABLE')
    throw new Failure(6, 'APPLICATION_VERIFICATION_FAILED')
  }
  let admission
  try {
    const raw = readBounded(resolve(directory, config.admissionPolicy), 8192)
    admission = admissionPolicy(manifest, parseExactJson(raw, 8192))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Failure(4, 'ADMISSION_FILE_UNAVAILABLE')
    throw new Failure(2, 'ADMISSION_POLICY_INVALID')
  }
  let firstScanBlock: string | null = null
  let deploymentSha256: string | null = null
  if (chain.mode !== 'fixture') {
    const env = chainEnvironment(chain, directory, 'preflight')
    let sources
    try {
      sources = qualifiedSources(manifest, (key) => {
        if (!env[key]) throw new Failure(2, 'MISSING_SOURCE_CONFIGURATION')
        return env[key]
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new Failure(4, 'DEPLOYMENT_FILE_UNAVAILABLE')
      throw new Failure(6, 'DEPLOYMENT_CONFIGURATION_INVALID')
    }
    try {
      await sources.checkDeployment()
    } catch (error) {
      if (
        error instanceof Error &&
        ['DEPLOYMENT_MISMATCH', 'ZodError', 'SyntaxError'].some(
          (code) => error.name === code || error.message === code,
        )
      )
        throw new Failure(6, 'CHAIN_VERIFICATION_FAILED')
      throw new Failure(4, 'CHAIN_SOURCE_UNAVAILABLE')
    }
    firstScanBlock = sources.firstScanBlock
    deploymentSha256 = chain.sha256
  }
  if (
    config.producerDelivery &&
    !manifest.lanes.some(
      (lane) => lane.producer === config.producerDelivery?.producer,
    )
  )
    throw new Failure(2, 'PRODUCER_NOT_IN_MANIFEST')
  const sender = config.publisherSender
  if (sender) {
    if (manifest.domain.chainId !== 4311928n)
      throw new Failure(2, 'UNQUALIFIED_LOCAL_SENDER_CHAIN')
    if (manifest.lanes.some((lane) => lane.producer === sender.payer))
      throw new Failure(2, 'PAYER_MUST_BE_SEPARATE')
    try {
      uint64(sender.initialNonce)
      uint256(sender.totalBudgetWei)
      readDispatchFees(resolve(directory, sender.feesFile), sender.feesSha256)
    } catch {
      throw new Failure(2, 'SENDER_CONFIGURATION_INVALID')
    }
  }
  const effective = {
    ...(sender
      ? {
          publisherSender: {
            payer: sender.payer,
            initialNonce: sender.initialNonce,
            totalBudgetWei: sender.totalBudgetWei,
            feesSha256: sender.feesSha256,
          },
        }
      : {}),
    version: config.version,
    ...(config.consumer
      ? {
          consumer: {
            subscriptionId: config.consumer.subscriptionId,
            consumerId: config.consumer.consumerId,
            capacity: config.consumer.capacity,
          },
        }
      : {}),
    ...(config.producerDelivery
      ? { outboxProducer: config.producerDelivery.producer }
      : {}),
    profile: config.profile,
    gatewayPort: config.gatewayPort,
    minimumFreeMiB: config.minimumFreeMiB,
    chainMode: chain.mode,
    deploymentSha256,
    admissionPolicySha256: admission.digest,
    admissionPolicy: admission.policy,
    applicationSha256: manifest.digest,
    chainId: manifest.domain.chainId.toString(),
    registry: manifest.domain.verifyingContract,
    appId: manifest.appId,
    maxPayloadBytes: MAX_PAYLOAD_BYTES,
    maxRecords: MAX_RECORDS,
    maxBatchBytes: MAX_BATCH_BYTES,
  }
  const sha256 = createHash('sha256')
    .update(JSON.stringify(effective))
    .digest('hex')
  return { status: 0 as const, firstScanBlock, data: { effective, sha256 } }
}
