import { parseArgs } from 'node:util'
import {
  createConfigSnapshot,
  verifyConfigSnapshot,
} from './config-snapshot.ts'
process.umask(0o077)
try {
  const args = process.argv.slice(2)
  if (args[0] === '--') args.shift()
  const action = args.shift()
  if (action !== 'create' && action !== 'verify')
    throw new Error('INVALID_ARGUMENTS')
  const names =
    action === 'create' ? ['config', 'output'] : ['bundle', 'sha256']
  const options: Record<string, { type: 'string' }> = Object.fromEntries(
    names.map((name) => [name, { type: 'string' }]),
  )
  const { values, tokens } = parseArgs({ args, options, tokens: true })
  if (tokens.length !== 2 || names.some((n) => !values[n]))
    throw new Error('INVALID_ARGUMENTS')
  const result =
    action === 'create'
      ? await createConfigSnapshot(values.config!, values.output!)
      : verifyConfigSnapshot(values.bundle!, values.sha256!)
  console.log(JSON.stringify({ state: 'PASSED', ...result }))
} catch (error) {
  console.error(
    JSON.stringify({
      state: 'FAILED',
      code:
        error instanceof Error && /^[A-Z_]+$/.test(error.message)
          ? error.message
          : 'CONFIG_SNAPSHOT_FAILED',
    }),
  )
  process.exitCode = 1
}
