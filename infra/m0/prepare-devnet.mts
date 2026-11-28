import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const directory = mkdtempSync(join(tmpdir(), 'blobbus-m0-'))
const key = generatePrivateKey()
const balance = { [privateKeyToAccount(key).address]: { balance: '10ETH' } }
if (
  process.argv.slice(2).length &&
  !(process.argv.length === 3 && process.argv[2] === '--second-publisher')
)
  throw new Error('Unknown devnet option')
if (process.argv[2] === '--second-publisher') {
  const second = generatePrivateKey()
  const address = privateKeyToAccount(second).address.toLowerCase()
  balance[address] = { balance: '10ETH' }
  writeFileSync(join(directory, 'second-payer.address'), address, {
    flag: 'wx',
    mode: 0o600,
  })
  writeFileSync(join(directory, 'second-payer'), second, {
    flag: 'wx',
    mode: 0o600,
  })
}
const template = readFileSync(new URL('./devnet.yaml', import.meta.url), 'utf8')
const config = template.replace(
  'network_params:\n',
  `network_params:\n  prefunded_accounts: '${JSON.stringify(balance)}'\n`,
)
writeFileSync(join(directory, 'payer'), key, { flag: 'wx', mode: 0o600 })
writeFileSync(join(directory, 'config.yaml'), config, { flag: 'wx' })
console.log(directory)
