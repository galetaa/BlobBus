import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import pg from 'pg'
import { z } from 'zod'
import { readApplication, readBounded } from '@blobbus/config/files'
import { parseExactJson } from '@blobbus/config'
import { networkEnvironment } from './benchmark-network-config.js'
import { networkRuntimeFingerprint } from '../../benchmark-runner/dist/network-runtime.js'
import { prepareNetworkWorkload } from './benchmark-network-workload.js'
import { DisposableNetworkFaultController, inspectNetworkFaultConfiguration } from './benchmark-network-faults.js'
import { comparisonJson, comparisonSha256, createNetworkComparisonPlan, networkQualificationCells,
  PublisherNetworkComparisonDriver, runNetworkComparison, type NetworkComparisonPlan,
  type PreparedComparisonFactory } from './benchmark-network-comparison.js'

const hash = z.string().regex(/^[a-f0-9]{64}$/), file = z.string().refine(isAbsolute)
const preparedStack = z.strictObject({
  rowId: z.string().min(1).max(200), applicationFile: file, applicationSha256: hash, schemaDirectory: file,
  environment: networkEnvironment, contextId: z.uuid(), profileSha256: hash, resetSnapshotSha256: hash,
  actorId: z.uuid(), sessionFile: file, publisherDatabaseUrlFile: file, workloadId: z.string().min(1),
  faultConfigurationFile: file.optional(), faultConfigurationSha256: hash.optional(),
}).refine(s => !!s.faultConfigurationFile === !!s.faultConfigurationSha256)
const configurationSchema = z.strictObject({ version: z.literal('bb1-network-comparison-config-v1'),
  scope: z.literal('LOCAL_DISPOSABLE_RESEARCH'), stacks: z.array(preparedStack).max(1000) })
function pinned(path: string, pin: string) {
  hash.parse(pin)
  const raw = readBounded(resolve(path), 16 * 1024 * 1024)
  if (createHash('sha256').update(raw).digest('hex') !== pin) throw Error('NETWORK_COMPARISON_FILE_PIN_MISMATCH')
  return parseExactJson(raw, 16 * 1024 * 1024)
}
function factory(configuration: z.infer<typeof configurationSchema>): PreparedComparisonFactory {
  const stacks = new Map(configuration.stacks.map(s => [s.rowId, s]))
  if (stacks.size !== configuration.stacks.length) throw Error('DUPLICATE_NETWORK_COMPARISON_STACK')
  return {
    async inspect(row) {
      const s = stacks.get(row.id)
      if (row.scenario === 'W7-outages') {
        if (!s?.faultConfigurationFile || !s.faultConfigurationSha256) return { available: false, reasons: ['NETWORK_FAULT_CONTROLLER_NOT_CONFIGURED'] }
        try { await inspectNetworkFaultConfiguration(pinned(s.faultConfigurationFile, s.faultConfigurationSha256)) }
        catch { return { available: false, reasons: ['NETWORK_FAULT_CONTROLLER_CONFIGURATION_INVALID'] } }
      }
      return { available: !!s && s.environment.enabled && s.environment.allowSpend,
        reasons: !s ? ['NETWORK_COMPARISON_STACK_NOT_CONFIGURED'] : !s.environment.enabled ? ['NETWORK_DISABLED'] : !s.environment.allowSpend ? ['NETWORK_SPEND_NOT_AUTHORIZED'] : ['CONFIGURED_REQUIRES_LIVE_PREFLIGHT'] }
    },
    async open(row, directory) {
      const s = stacks.get(row.id)
      if (!s) throw Error('NETWORK_COMPARISON_STACK_NOT_CONFIGURED')
      const manifest = readApplication(s.applicationFile, s.applicationSha256, s.schemaDirectory)
      const secret = (path: string) => readBounded(path, 16384).toString('utf8').trim()
      const databaseUrl = secret(s.publisherDatabaseUrlFile), url = new URL(databaseUrl)
      if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost','127.0.0.1','[::1]'].includes(url.hostname))
        throw Error('NETWORK_COMPARISON_REQUIRES_LOCAL_DATABASE')
      const session = secret(s.sessionFile)
      if (!/^[A-Za-z0-9_-]{32,256}$/.test(session)) throw Error('NETWORK_COMPARISON_SESSION_INVALID')
      const publisherDb = new pg.Pool({ connectionString: databaseUrl, max: 2,
        connectionTimeoutMillis: 10000, statement_timeout: 10000, query_timeout: 15000 })
      let faultController: DisposableNetworkFaultController | undefined
      try {
        if (row.scenario === 'W7-outages') {
          if (!s.faultConfigurationFile || !s.faultConfigurationSha256) throw Error('NETWORK_FAULT_CONTROLLER_NOT_CONFIGURED')
          const fault = await inspectNetworkFaultConfiguration(pinned(s.faultConfigurationFile, s.faultConfigurationSha256))
          if (fault.chainId !== String(manifest.domain.chainId) || fault.consensusGenesisValidatorsRoot !== s.environment.consensusGenesisValidatorsRoot)
            throw Error('NETWORK_FAULT_DOMAIN_MISMATCH')
          faultController = await DisposableNetworkFaultController.open(fault, join(directory, 'fault-controller'))
        }
      } catch (e) { await publisherDb.end(); throw e }
      return { manifest, environment: s.environment, publisherDb, contextId: s.contextId,
        actor: { userId: s.actorId, session }, workloadId: s.workloadId, profileSha256: s.profileSha256,
        resetSnapshotSha256: s.resetSnapshotSha256, ...(faultController ? { faultController } : {}),
        close: async () => { await faultController?.close(); await publisherDb.end() } }
    },
  }
}

async function main() {
  const [action, ...args] = process.argv.slice(2)
  if (action === 'identity' && args.length === 0) { console.log(comparisonJson(networkRuntimeFingerprint())); return }
  if (action === 'workload' && args.length === 6 && args[5] === '--local-disposable') {
    const generated = await prepareNetworkWorkload(args[0]!, Number(args[1]), args[2]!, args[3]!)
    const directory = resolve(args[4]!)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const artifacts = [
      ['application.json', generated.applicationBytes], ['workload.json', generated.workloadBytes],
      ['BenchmarkOctets.v1.json', Buffer.from(generated.schema)], ['provenance.json', Buffer.from(comparisonJson(generated.provenance) + '\n')],
    ] as const
    for (const [name, bytes] of artifacts) writeFileSync(join(directory, name), bytes, { flag: 'wx', mode: 0o600, flush: true })
    const checksums = Object.fromEntries(artifacts.map(([name, bytes]) => [name, createHash('sha256').update(bytes).digest('hex')]))
    writeFileSync(join(directory, 'SHA256SUMS'), Object.entries(checksums).map(([name, pin]) => `${pin}  ${name}\n`).join(''), { flag: 'wx', mode: 0o600, flush: true })
    console.log(comparisonJson({ directory, checksums, provenance: generated.provenance, spend: 'NONE' }))
    return
  }
  if (action === 'matrix' && args.length === 0) {
    console.log(comparisonJson({ version: 'bb1-network-comparison-v1', cells: networkQualificationCells(),
      requiredPins: ['workloadSha256','resourcesSha256','resetSnapshotSha256'], state: 'NOT_EXECUTED' }))
    return
  }
  if (action === 'plan' && args.length === 3) {
    const plan = createNetworkComparisonPlan(parseExactJson(readBounded(resolve(args[0]!), 1048576), 1048576), args[1]!)
    const bytes = comparisonJson(plan) + '\n'
    writeFileSync(resolve(args[2]!), bytes, { flag: 'wx', mode: 0o600, flush: true })
    console.log(comparisonJson({ plan: resolve(args[2]!), planSha256: comparisonSha256(plan),
      fileSha256: createHash('sha256').update(bytes).digest('hex'), scope: plan.scope, arms: plan.rows.length, spend: 'NONE' }))
    return
  }
  if (action === 'audit' && args.length === 2) {
    const root = resolve(args[0]!)
    const plan = JSON.parse(readFileSync(resolve(root, 'plan.json'), 'utf8')) as NetworkComparisonPlan
    const report = await runNetworkComparison(plan, args[1]!, root, {
      capabilities: async () => ({ available: false, reasons: ['NOT_OBSERVED'] }),
      execute: async () => { throw Error('AUDIT_CANNOT_PUBLISH') },
    }, new AbortController().signal)
    console.log(comparisonJson(report))
    return
  }
  if (action === 'run' && args.length === 6 && args[5] === '--allow-spend') {
    const plan = JSON.parse(readFileSync(resolve(args[0]!), 'utf8')) as NetworkComparisonPlan
    if (comparisonSha256(plan) !== args[1]) throw Error('NETWORK_COMPARISON_PLAN_PIN_MISMATCH')
    const config = configurationSchema.parse(pinned(args[2]!, args[3]!))
    const stop = new AbortController()
    process.once('SIGINT', () => stop.abort(Error('NETWORK_COMPARISON_INTERRUPTED')))
    process.once('SIGTERM', () => stop.abort(Error('NETWORK_COMPARISON_INTERRUPTED')))
    const driver = new PublisherNetworkComparisonDriver(factory(config), plan.runtimeSha256)
    const report = await runNetworkComparison(plan, args[1]!, args[4]!, driver, stop.signal)
    console.log(comparisonJson({ status: report.status, expected: report.expected, observed: report.observed,
      reportSha256: comparisonSha256(report), source: report.source, g7: report.g7 }))
    if (report.status === 'BLOCKED') process.exitCode = 2
    return
  }
  throw Error('Usage: matrix | workload SCENARIO SEED CHAIN REGISTRY OUTPUT --local-disposable | plan CELLS_JSON RUNTIME_SHA OUTPUT | audit DIRECTORY PLAN_SHA | run PLAN PLAN_SHA CONFIG CONFIG_FILE_SHA OUTPUT --allow-spend')
}
void main().catch(error => {
  // Never echo operator credential/configuration values in a failed CLI command.
  console.error(error instanceof Error && /^[A-Z_]+(?:[:,][A-Z_,]+)?$/.test(error.message) ? error.message : 'NETWORK_COMPARISON_FAILED')
  process.exitCode = 1
})
