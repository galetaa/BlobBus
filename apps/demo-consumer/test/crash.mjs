import process from 'node:process'
import { open, events, delivery } from './support.mjs'
const [path, phase] = process.argv.slice(2),
  store = open(path)
const die = () => process.kill(process.pid, 'SIGKILL')
if (phase === 'before') {
  store.db.function('kill_consumer', die)
  store.db.exec(
    'CREATE TEMP TRIGGER kill_after_job AFTER INSERT ON jobs BEGIN SELECT kill_consumer(); END',
  )
}
await store.apply(await delivery(events[0]))
die()
