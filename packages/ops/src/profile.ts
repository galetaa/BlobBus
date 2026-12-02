import { randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { Failure, type Exit } from './failure.ts'
import { parseExactJson } from '../../config/src/json.ts'
import { readBounded } from '../../config/src/read-bounded.ts'

export const root = fileURLToPath(new URL('../../../', import.meta.url))
const profiles = z.enum([
  'local-demo',
  'ci',
  'local-full',
  'testnet',
  'prod-like',
  'course-demo',
])
const path = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes('\0'))
  .meta({ pattern: '^[^\\x00]+$' })
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const liveChain = z.strictObject({
  mode: z.enum(['local-electra', 'testnet-electra']),
  deployment: path,
  sha256: digest,
  executionUrlFile: path,
  beaconUrlFile: path,
})
export const profileSchema = z.strictObject({
  version: z.literal(1),
  profile: profiles,
  gatewayPort: z.number().int().min(1).max(65535),
  minimumFreeMiB: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  admissionPolicy: path,
  consumer: z
    .strictObject({
      subscriptionId: z.uuid(),
      consumerId: z.uuid(),
      credentialFile: path,
      capacity: z.number().int().min(1).max(500),
    })
    .optional(),
  publisherSender: z
    .strictObject({
      payer: z.string().regex(/^0x[0-9a-f]{40}$/),
      payerKeyFile: path,
      initialNonce: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
      totalBudgetWei: z.string().regex(/^[1-9][0-9]{0,77}$/),
      feesFile: path,
      feesSha256: digest,
    })
    .optional(),
  producerDelivery: z
    .strictObject({
      producer: z.string().regex(/^0x[0-9a-f]{40}$/),
      signerKeyFile: path,
      intakeCredentialFile: path,
    })
    .optional(),
  application: z.strictObject({
    manifest: path,
    sha256: digest,
    schemas: path,
  }),
  chain: z.union([z.strictObject({ mode: z.literal('fixture') }), liveChain]),
})
export const allowedModes: Record<
  z.infer<typeof profiles>,
  readonly string[]
> = {
  'local-demo': ['fixture', 'local-electra'],
  ci: ['fixture'],
  'local-full': ['local-electra'],
  testnet: ['testnet-electra'],
  'prod-like': ['local-electra', 'testnet-electra'],
  'course-demo': ['local-electra', 'testnet-electra'],
}
export function jsonSchema() {
  return {
    ...z.toJSONSchema(profileSchema),
    allOf: [
      {
        if: {
          anyOf: [
            { required: ['producerDelivery'] },
            { required: ['publisherSender'] },
            { required: ['consumer'] },
          ],
        },
        then: {
          properties: {
            chain: { properties: { mode: { const: 'local-electra' } } },
          },
        },
      },
      ...Object.entries(allowedModes).map(([profile, modes]) => ({
        if: { properties: { profile: { const: profile } } },
        then: {
          properties: { chain: { properties: { mode: { enum: modes } } } },
        },
      })),
    ],
  }
}
export { Failure, type Exit } from './failure.ts'

export function loadProfile(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
) {
  try {
    const args = argv[0] === '--' ? argv.slice(1) : argv
    const { values, tokens } = parseArgs({
      args,
      tokens: true,
      options: {
        profile: { type: 'string' },
        config: { type: 'string' },
        json: { type: 'boolean' },
      },
    })
    const names = tokens.filter((t) => t.kind === 'option').map((t) => t.name)
    if (new Set(names).size !== names.length)
      throw new Failure(2, 'DUPLICATE_OPTION')
    const profile = profiles.parse(values.profile ?? env.BB_ENV)
    const specified = values.config ?? env.BB_CONFIG_FILE
    if (specified === undefined && !['ci', 'local-demo'].includes(profile))
      throw new Failure(2, 'EXPLICIT_CONFIG_REQUIRED')
    const file =
      specified === undefined
        ? resolve(root, 'infra/profiles', profile + '.json')
        : resolve(path.parse(specified))
    const config = profileSchema.parse(
      parseExactJson(readBounded(file, 65536), 65536),
    )
    if (config.profile !== profile) throw new Failure(2, 'PROFILE_MISMATCH')
    const mode = config.chain.mode
    if (!allowedModes[profile].includes(mode))
      throw new Failure(2, 'CHAIN_PROFILE_MISMATCH')
    if (config.producerDelivery && config.chain.mode !== 'local-electra')
      throw new Failure(2, 'PRODUCER_DELIVERY_REQUIRES_PRIVATE_CHAIN')
    if (config.publisherSender && mode !== 'local-electra')
      throw new Failure(2, 'SENDER_REQUIRES_PRIVATE_CHAIN')
    if (config.consumer && mode !== 'local-electra')
      throw new Failure(2, 'CONSUMER_REQUIRES_PRIVATE_READER')
    if (specified === undefined && profile === 'local-demo' && env.BB_MAIN_DEMO_PORT !== undefined) {
      const port = env.BB_MAIN_DEMO_PORT
      if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535)
        throw new Failure(2, 'INVALID_DEMO_PORT')
      config.gatewayPort = Number(port)
    }
    return { config, directory: dirname(file) }
  } catch (error) {
    if (error instanceof Failure) throw error
    throw new Failure(2, 'INVALID_ARGUMENTS_OR_CONFIG')
  }
}
export type Loaded = ReturnType<typeof loadProfile>
export async function run(
  command: string,
  operation: (loaded: Loaded) => Promise<{
    status: Exit
    data: Record<string, unknown>
  }>,
) {
  const requestId = randomUUID()
  let status: Exit
  let data: Record<string, unknown>
  let profile: string | undefined
  try {
    const loaded = loadProfile(process.argv.slice(2))
    profile = loaded.config.profile
    const outcome = await operation(loaded)
    status = outcome.status
    data = outcome.data
  } catch (error) {
    status = error instanceof Failure ? error.status : 4
    data = {
      code: error instanceof Failure ? error.message : 'DEPENDENCY_UNAVAILABLE',
    }
  }
  const report = {
    state: status === 0 ? 'PASSED' : 'FAILED',
    operationId: command,
    requestId,
    retryable: status === 4,
    profile,
    ...data,
  }
  process.stdout.write(
    JSON.stringify(
      report,
      null,
      process.argv.includes('--json') ? undefined : 2,
    ) + '\n',
  )
  process.exitCode = status
}
