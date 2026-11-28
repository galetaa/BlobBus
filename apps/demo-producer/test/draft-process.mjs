import process from 'node:process'
import { randomUUID } from 'node:crypto'
import { actor, catalog } from './draft-support.mjs'
const [path, id, mode, key = randomUUID()] = process.argv.slice(2)
const c = catalog(path),
  die = () => process.kill(process.pid, 'SIGKILL')
// Test-only TEMP triggers run inside the real publish transaction at each durable write.
const cutpoints = new Map([
  ['lane', 'INSERT ON producer_lanes'],
  ['outbox', 'INSERT ON outbox'],
  ['business', 'INSERT ON business_entities'],
  ['reservation', 'UPDATE ON job_identity_reservations'],
  ['producerReceipt', 'INSERT ON producer_commands'],
  ['freeze', 'UPDATE ON job_drafts'],
  ['before', 'INSERT ON job_command_receipts'],
  ['audit', 'INSERT ON job_draft_audit'],
])
const cutpoint = cutpoints.get(mode)
if (cutpoint) {
  c.db.function('kill_at_write', die)
  c.db.exec(
    'CREATE TEMP TRIGGER crash_during_publish AFTER ' +
      cutpoint +
      ' BEGIN SELECT kill_at_write(); END',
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
