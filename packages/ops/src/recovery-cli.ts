import process from 'node:process'
import console from 'node:console'
import { parseArgs } from 'node:util'
import { createSqliteBackup, recoverSqliteBackup } from './sqlite-recovery.ts'
import {
  createPostgresBackup,
  recoverPostgresBackup,
  drillPostgres,
} from './postgres-recovery.ts'
process.umask(0o077)
const [store, ...args] = process.argv.slice(2)
try {
  if (store !== 'sqlite' && store !== 'postgres')
    throw new Error('INVALID_ARGUMENTS')
  if (args[0] === '--') args.shift()
  const action = args.shift()
  const options: Record<string, { type: 'string' }> = {
    'key-file': { type: 'string' },
  }
  if (action === 'create') {
    if (store === 'sqlite') options.source = { type: 'string' }
  } else if (action === 'verify' || action === 'restore') {
    options.bundle = { type: 'string' }
    options.sha256 = { type: 'string' }
  } else if (action === 'drill' && store === 'postgres') {
    delete options['key-file']
  } else throw new Error('INVALID_ARGUMENTS')
  if (action === 'create' || action === 'restore')
    options.output = { type: 'string' }
  const { values, tokens } = parseArgs({ args, options, tokens: true })
  if (
    tokens.length !== Object.keys(options).length ||
    Object.keys(options).some((k) => !values[k])
  )
    throw new Error('INVALID_ARGUMENTS')
  let result
  if (action === 'drill') result = await drillPostgres()
  else if (action === 'create') {
    result =
      store === 'sqlite'
        ? await createSqliteBackup(
            values.source!,
            values.output!,
            values['key-file']!,
          )
        : await createPostgresBackup(values.output!, values['key-file']!)
  } else {
    const recover =
      store === 'sqlite' ? recoverSqliteBackup : recoverPostgresBackup
    result = await recover(
      values.bundle!,
      values.sha256!,
      values['key-file']!,
      values.output,
    )
  }
  console.log(
    JSON.stringify({
      state: 'PASSED',
      operation: store + '-' + action,
      ...result,
    }),
  )
} catch (e) {
  const code =
    e instanceof Error && /^[A-Z][A-Z_]+$/.test(e.message)
      ? e.message
      : store === 'postgres'
        ? 'POSTGRES_BACKUP_FAILED'
        : 'SQLITE_BACKUP_FAILED'
  console.error(JSON.stringify({ state: 'FAILED', code }))
  process.exitCode = 1
}
