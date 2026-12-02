import { parseArgs } from 'node:util'
import { createFullBackup, verifyFullBackup, restoreFullBackup } from './full-backup.ts'
import { recordVerifiedRecovery } from '@blobbus/observability/recovery'

process.umask(0o077)
try {
  const args = process.argv.slice(2)
  if (args[0] === '--') args.shift()
  const action = args.shift()
  if (!['create', 'verify', 'restore'].includes(action ?? '')) throw new Error('INVALID_ARGUMENTS')
  const names = action === 'create' ? ['config', 'source', 'output', 'key-file'] : ['bundle', 'sha256', 'key-file', ...(action === 'restore' ? ['output'] : [])]
  const options = Object.fromEntries(names.map(name => [name, { type: 'string' as const }]))
  const { values, tokens } = parseArgs({ args, options, tokens: true })
  if (tokens.length !== names.length || names.some(name => !values[name])) throw new Error('INVALID_ARGUMENTS')
  const result = action === 'create'
    ? await createFullBackup({ profileFile: values.config!, sourceDirectory: values.source!, output: values.output!, keyFile: values['key-file']! })
    : action === 'restore'
      ? await restoreFullBackup(values.bundle!, values.sha256!, values['key-file']!, values.output!)
      : await verifyFullBackup(values.bundle!, values.sha256!, values['key-file']!)
  if (action === 'verify') await recordVerifiedRecovery({ store: 'full', action, result })
  console.log(JSON.stringify({ state: 'PASSED', operation: 'full-backup-' + action, result }))
} catch (error) {
  console.error(JSON.stringify({ state: 'FAILED', code: error instanceof Error && /^[A-Z_]{1,80}$/.test(error.message) ? error.message : 'FULL_BACKUP_FAILED' }))
  process.exitCode = 1
}
