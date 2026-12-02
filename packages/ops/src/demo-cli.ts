import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { loadProfile } from './profile.ts'
import { storage } from './storage.ts'
import { demoError, runDemo } from './demo.ts'

let runId: string | undefined
try {
  const args = process.argv.slice(2); if (args[0] === '--') args.shift()
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    profile: { type: 'string' }, config: { type: 'string' }, scenario: { type: 'string' },
    'run-id': { type: 'string' }, output: { type: 'string' }, 'timeout-seconds': { type: 'string' },
    'dry-run': { type: 'boolean' }, json: { type: 'boolean' },
  } })
  if (Object.keys(values).length !== tokens.length) throw new Error('DUPLICATE_OPTION')
  const profileArgs = (['profile', 'config'] as const).flatMap(key => typeof values[key] === 'string' ? ['--' + key, values[key] as string] : [])
  const loaded = loadProfile(profileArgs), scenario = z.enum(['happy-path', 'outbox']).parse(values.scenario ?? 'happy-path')
  runId = z.uuid().parse(values['run-id'] ?? randomUUID()).toLowerCase()
  const sessionFile = process.env.BB_OPS_SESSION_FILE
  if (!sessionFile) throw new Error('SESSION_FILE_REQUIRED')
  const timeout = values['timeout-seconds'] === undefined ? 1800 : Number(z.string().regex(/^[1-9][0-9]{0,3}$/).parse(values['timeout-seconds']))
  const result = await runDemo({ loaded, scenario, runId, sessionFile, timeoutMs: timeout * 1000,
    origin: process.env.BB_PUBLIC_ORIGIN ?? 'http://127.0.0.1:' + loaded.config.gatewayPort,
    directory: String(values.output ?? join(storage(loaded.config.profile).directory, 'demo-runs')),
    dryRun: Boolean(values['dry-run']),
  })
  process.stdout.write(JSON.stringify(result, null, values.json ? undefined : 2) + '\n')
  process.exitCode = result.state === 'PASSED' || result.state === 'PREVIEW' ? 0 : 4
} catch (error) {
  process.stdout.write(JSON.stringify({ state: 'UNRESOLVED', runId, code: demoError(error), recovery: 'REPLAY_SAME_RUN_ID' }) + '\n')
  process.exitCode = 4
}
