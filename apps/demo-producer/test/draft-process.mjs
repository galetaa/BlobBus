import process from 'node:process'
import { randomUUID } from 'node:crypto'
import { actor, catalog } from './draft-support.mjs'
const [path, id, mode, key = randomUUID()] = process.argv.slice(2)
const c = catalog(path),
  die = () => process.kill(process.pid, 'SIGKILL')
if (mode === 'before') {
  c.db.function('kill_at_receipt', die)
  c.db.exec(
    'CREATE TEMP TRIGGER crash_after_receipt AFTER INSERT ON job_command_receipts BEGIN SELECT kill_at_receipt(); END',
  )
}
try {
  const action =
    mode === 'delete' ? 'DELETE' : mode === 'update' ? 'UPDATE' : 'PUBLISH'
  const r = c.mutate(actor, action, id, key, {
    expectedRevision: '1',
    ...(action === 'UPDATE' ? { changes: { title: key } } : {}),
    reason: 'publish-race',
  })
  if (mode === 'after') die()
  process.stdout.write(JSON.stringify(r))
} catch (e) {
  process.stdout.write(JSON.stringify({ status: e.status, code: e.message }))
} finally {
  c.db.close()
}
