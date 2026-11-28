import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rm } from 'node:fs/promises'
import { join, dirname, resolve } from 'node:path'
import { z } from 'zod'
import { parseExactJson, sha256Hex } from '@blobbus/config'
import { readApplication, readBounded } from '@blobbus/config/files'
import { admissionPolicy } from '@blobbus/config/admission-policy'
import { readDispatchFees } from '@blobbus/config/dispatch-fees'
import { pinnedDeployment } from '@blobbus/chain/sources'
import { loadProfile, profileSchema } from './profile.ts'
import {
  durable,
  publishDirectory,
  sha256,
  staging,
  writeManifest,
} from './backup-files.ts'

const schemaName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.json$/)
const refs = z.object({
  schemas: z
    .array(z.object({ file: schemaName }))
    .min(1)
    .max(256),
})
const record = z.strictObject({
  format: z.literal('blobbus-configuration-v1'),
  profile: profileSchema.shape.profile,
  files: z.record(z.string(), sha256),
})
type Profile = z.infer<typeof profileSchema>

// Fixed destinations isolate secret references from the data copied into a release.
function portable(original: Profile): Profile {
  const profile = structuredClone(original)
  profile.application.manifest = 'application.json'
  profile.application.schemas = 'schemas'
  profile.admissionPolicy = 'admission.json'
  if (profile.chain.mode !== 'fixture') {
    profile.chain.deployment = 'deployment.json'
    profile.chain.executionUrlFile = 'secrets/el.url'
    profile.chain.beaconUrlFile = 'secrets/cl.url'
  }
  if (profile.publisherSender) {
    profile.publisherSender.feesFile = 'fees.json'
    profile.publisherSender.payerKeyFile = 'secrets/payer.key'
  }
  if (profile.producerDelivery) {
    profile.producerDelivery.signerKeyFile = 'secrets/producer.key'
    profile.producerDelivery.intakeCredentialFile = 'secrets/intake.key'
  }
  if (profile.consumer) profile.consumer.credentialFile = 'secrets/consumer.key'
  return profile
}
async function save(path: string, bytes: Uint8Array) {
  const file = await open(path, 'wx', 0o600)
  try {
    await file.writeFile(bytes)
    await file.sync()
  } finally {
    await file.close()
  }
}
function check(directory: string, expected: z.infer<typeof record>) {
  const original = loadProfile([
    '--profile',
    expected.profile,
    '--config',
    join(directory, 'original.json'),
  ]).config
  const profile = portable(original)
  const resources = new Map<string, number>([
    ['original.json', 65536],
    ['profile.json', 65536],
    ['application.json', 1048576],
    ['admission.json', 8192],
  ])
  if (profile.chain.mode !== 'fixture') resources.set('deployment.json', 131072)
  if (profile.publisherSender) resources.set('fees.json', 8192)
  const appBytes = readBounded(join(directory, 'application.json'), 1048576)
  if (sha256Hex(appBytes) !== profile.application.sha256)
    throw new Error('CONFIG_SNAPSHOT_PIN_MISMATCH')
  for (const ref of refs.parse(parseExactJson(appBytes, 1048576)).schemas)
    resources.set('schemas/' + ref.file, 131072)
  if (Object.keys(expected.files).length !== resources.size)
    throw new Error('CONFIG_SNAPSHOT_MEMBER_MISMATCH')
  for (const [file, limit] of resources) {
    if (
      sha256Hex(readBounded(join(directory, file), limit)) !==
      expected.files[file]
    )
      throw new Error('CONFIG_SNAPSHOT_MEMBER_MISMATCH')
  }
  if (
    sha256Hex(Buffer.from(JSON.stringify(profile, null, 2) + '\n')) !==
    expected.files['profile.json']
  )
    throw new Error('CONFIG_SNAPSHOT_PROFILE_MISMATCH')
  const app = readApplication(
    join(directory, 'application.json'),
    profile.application.sha256,
    join(directory, 'schemas'),
  )
  admissionPolicy(
    app,
    parseExactJson(readBounded(join(directory, 'admission.json'), 8192), 8192),
  )
  if (profile.publisherSender)
    readDispatchFees(
      join(directory, 'fees.json'),
      profile.publisherSender.feesSha256,
    )
  if (profile.chain.mode !== 'fixture') {
    const chain = profile.chain
    const deploymentSettings: Record<string, string> = {
      BB_DEPLOYMENT_MANIFEST_FILE: join(directory, chain.deployment),
      BB_DEPLOYMENT_MANIFEST_SHA256: chain.sha256,
    }
    pinnedDeployment(app, (key) => {
      const value = deploymentSettings[key]
      if (!value) throw new Error('MISSING_DEPLOYMENT_CONFIGURATION')
      return value
    })
  }
  return {
    profile: profile.profile,
    applicationSha256: app.digest,
    chainId: String(app.domain.chainId),
    registry: app.domain.verifyingContract,
    files: resources.size,
  }
}
export function verifyConfigSnapshot(bundle: string, expected: string) {
  const bytes = readBounded(join(bundle, 'manifest.json'), 65536)
  if (
    createHash('sha256').update(bytes).digest('hex') !== sha256.parse(expected)
  )
    throw new Error('BACKUP_MANIFEST_MISMATCH')
  return check(bundle, record.parse(parseExactJson(bytes, 65536)))
}
export async function createConfigSnapshot(file: string, output: string) {
  const stage = await staging(output)
  try {
    const files: Record<string, string> = {}
    const put = async (name: string, bytes: Uint8Array) => {
      await save(join(stage, name), bytes)
      files[name] = sha256Hex(bytes)
    }
    const raw = readBounded(file, 65536)
    const original = profileSchema.parse(parseExactJson(raw, 65536))
    await put('original.json', raw)
    const base = dirname(resolve(file))
    const copy = async (name: string, source: string, limit: number) =>
      put(name, readBounded(resolve(base, source), limit))
    await put(
      'profile.json',
      Buffer.from(JSON.stringify(portable(original), null, 2) + '\n'),
    )
    const app = readBounded(
      resolve(base, original.application.manifest),
      1048576,
    )
    if (sha256Hex(app) !== original.application.sha256)
      throw new Error('CONFIG_SNAPSHOT_PIN_MISMATCH')
    await put('application.json', app)
    await mkdir(join(stage, 'schemas'), { mode: 0o700 })
    for (const name of new Set(
      refs.parse(parseExactJson(app, 1048576)).schemas.map((r) => r.file),
    ))
      await copy(
        'schemas/' + name,
        join(original.application.schemas, name),
        131072,
      )
    await durable(join(stage, 'schemas'))
    await copy('admission.json', original.admissionPolicy, 8192)
    if (original.chain.mode !== 'fixture')
      await copy('deployment.json', original.chain.deployment, 131072)
    if (original.publisherSender)
      await copy('fees.json', original.publisherSender.feesFile, 8192)
    const pin = await writeManifest(
      stage,
      record.parse({
        format: 'blobbus-configuration-v1',
        profile: original.profile,
        files,
      }),
    )
    const result = verifyConfigSnapshot(stage, pin)
    return {
      ...result,
      sha256: pin,
      path: await publishDirectory(
        stage,
        output,
        'configuration-' + randomUUID(),
      ),
    }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
