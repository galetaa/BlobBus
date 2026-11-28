import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const directory = mkdtempSync(join(tmpdir(), 'blobbus-m0-'))
const key = generatePrivateKey()
const balance = { [privateKeyToAccount(key).address]: { balance: '10ETH' } }
const template = readFileSync(new URL('./devnet.yaml', import.meta.url), 'utf8')
const config = template.replace(
  'network_params:\n',
  `network_params:\n  prefunded_accounts: '${JSON.stringify(balance)}'\n`,
)
writeFileSync(join(directory, 'payer'), key, { flag: 'wx', mode: 0o600 })
writeFileSync(join(directory, 'config.yaml'), config, { flag: 'wx' })
console.log(directory)
