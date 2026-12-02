// Inputs for the disposable private network, never public-chain credentials.
import { generateMnemonic, english, generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const directory = process.argv[2]!
const write = (name: string, value: string) => writeFileSync(join(directory, name), value, { flag: 'wx', mode: 0o600 })
const balances: Record<string, { balance: string }> = {}
for (const name of ['payer', 'sender', 'producer', 'benchmark']) {
  const key = generatePrivateKey()
  const address = privateKeyToAccount(key).address.toLowerCase()
  write(name, key)
  write(name + '.address', address)
  if (name === 'payer' || name === 'sender') balances[address] = { balance: '10ETH' }
}
write(
  'genesis.env',
  [
    'export CHAIN_ID=4311928',
    'export ELECTRA_FORK_EPOCH=0',
    'export NUMBER_OF_VALIDATORS=64',
    'export SLOT_DURATION_IN_SECONDS=6',
    'export GENESIS_DELAY=0',
    'export GENESIS_TIMESTAMP=' + Math.floor(Date.now() / 1000),
    "export EL_AND_CL_MNEMONIC='" + generateMnemonic(english) + "'",
    "export EL_PREMINE_ADDRS='" + JSON.stringify(balances) + "'",
  ].join('\n') + '\n',
)
