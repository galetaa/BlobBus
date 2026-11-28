import process from 'node:process'
import { transaction } from '../dist/index.js'
import { openStore, command, signer } from './support.mjs'

const [path, mode, key] = process.argv.slice(2)
const store = openStore(path)
const clock = () => 1700000000000n
const kill = () => process.kill(process.pid, 'SIGKILL')
if (mode === 'precommit') {
  transaction(store.db, () => {
    store.appendInTransaction(command, clock)
    kill()
  })
} else if (mode === 'postcommit') {
  store.append(command, clock)
  kill()
} else if (mode === 'signed') {
  await store.signPending(command.producer, async (hash) => {
    const sig = await signer.sign({ hash })
    kill()
    return sig
  })
} else if (mode === 'race') {
  store.append(
    {
      ...command,
      commandKey: key,
      payload: { ...command.payload, jobId: key },
    },
    clock,
  )
}
store.db.close()
