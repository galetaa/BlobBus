import { execFile } from 'node:child_process'
import { readFile, statfs } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { Failure, root, run, type Exit } from './profile.ts'

const exec = promisify(execFile)
async function tool(command: string, args: string[], pattern: RegExp) {
  const { stdout } = await exec(command, args, {
    timeout: 10000,
    maxBuffer: 65536,
  })
  const match = pattern.exec(stdout.trim())
  if (!match?.[1]) throw new Failure(6, 'UNEXPECTED_TOOL_RESPONSE')
  return match[1]
}
function pinned(actual: string, expected: string) {
  if (actual !== expected) throw new Failure(5, 'VERSION_MISMATCH')
  return actual
}
async function json(file: string) {
  return JSON.parse(await readFile(resolve(root, file), 'utf8')) as unknown
}
async function availablePort(port: number) {
  const server = createServer()
  await new Promise<void>((accept, reject) => {
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port, exclusive: true }, accept)
  }).catch(() => {
    throw new Failure(5, 'GATEWAY_PORT_UNAVAILABLE')
  })
  await new Promise<void>((accept, reject) =>
    server.close((error) => (error ? reject(error) : accept())),
  )
  return port
}
async function solcVersion() {
  const file = await readFile(resolve(root, 'contracts/foundry.toml'), 'utf8')
  const expected = /^solc_version\s*=\s*"(\d+\.\d+\.\d+)"$/m.exec(file)?.[1]
  if (!expected) throw new Failure(2, 'SOLC_PIN_MISSING')
  const locations = [
    process.env.XDG_DATA_HOME ?? resolve(homedir(), '.local/share'),
    homedir(),
  ]
  const candidates = locations.map((base, i) =>
    resolve(base, i === 0 ? 'svm' : '.svm', expected, 'solc-' + expected),
  )
  for (const candidate of candidates) {
    try {
      return pinned(
        await tool(candidate, ['--version'], /^Version: (\d+\.\d+\.\d+)\+/m),
        expected,
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return pinned(
    await tool('solc', ['--version'], /^Version: (\d+\.\d+\.\d+)\+/m),
    expected,
  )
}
await run('doctor', async ({ config }) => {
  const repo = z
    .object({
      packageManager: z.string(),
      devDependencies: z.object({ typescript: z.string() }),
    })
    .parse(await json('package.json'))
  const m0 = z
    .object({ architecture: z.string(), viem: z.string(), kzg: z.string() })
    .parse(await json('infra/m0/electra-clean-repeat.json'))
  const version = z.object({ version: z.string() })
  const forge = '@foundry-rs/forge-linux-amd64'
  const contracts = z
    .object({ devDependencies: z.record(z.string(), z.string()) })
    .parse(await json('contracts/package.json'))
  const checks: {
    name: string
    status: Exit
    value?: string | number
    code?: string
  }[] = []
  async function check(name: string, probe: () => Promise<string | number>) {
    try {
      checks.push({ name, status: 0, value: await probe() })
    } catch (error) {
      checks.push({
        name,
        status: error instanceof Failure ? error.status : 4,
        code:
          error instanceof Failure ? error.message : 'DEPENDENCY_UNAVAILABLE',
      })
    }
  }
  await Promise.all([
    check('node', async () =>
      pinned(
        process.versions.node,
        (await readFile(resolve(root, '.node-version'), 'utf8')).trim(),
      ),
    ),
    check('architecture', async () => pinned(process.arch, m0.architecture)),
    check('pnpm', async () =>
      pinned(
        await tool('pnpm', ['--version'], /^(\d+\.\d+\.\d+)$/),
        repo.packageManager.slice(5),
      ),
    ),
    check('typescript', async () =>
      pinned(
        await tool(
          process.execPath,
          [resolve(root, 'node_modules/typescript/bin/tsc'), '--version'],
          /^Version (\d+\.\d+\.\d+)$/,
        ),
        repo.devDependencies.typescript,
      ),
    ),
    check('forge', async () =>
      pinned(
        await tool(
          resolve(root, 'contracts/node_modules', forge, 'bin/forge'),
          ['--version'],
          /^forge Version: (\d+\.\d+\.\d+)$/m,
        ),
        contracts.devDependencies[forge] ?? '',
      ),
    ),
    check('solc', solcVersion),
    check('dockerEngine', () =>
      tool(
        'docker',
        ['version', '--format', '{{.Server.Version}}'],
        /^(\d+\.\d+\.\d+)(?:[-+].*)?$/,
      ),
    ),
    check('compose', () =>
      tool(
        'docker',
        ['compose', 'version', '--short'],
        /^v?(\d+\.\d+\.\d+)(?:[-+].*)?$/,
      ),
    ),
    check('sqlite', async () => {
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(':memory:')
      try {
        return version.parse(
          db.prepare('SELECT sqlite_version() AS version').get(),
        ).version
      } finally {
        db.close()
      }
    }),
    check('viem', async () =>
      pinned(
        version.parse(
          await json('packages/chain/node_modules/viem/package.json'),
        ).version,
        m0.viem,
      ),
    ),
    check('kzg', async () => {
      const v = pinned(
        version.parse(
          await json('packages/chain/node_modules/c-kzg/package.json'),
        ).version,
        m0.kzg,
      )
      try {
        const { initializeKzg } = await import('../../chain/src/kzg.ts')
        const kzg = initializeKzg()
        const blob = new Uint8Array(kzg.BYTES_PER_BLOB)
        blob[31] = 1
        const commitment = kzg.blobToKzgCommitment(blob)
        const proof = kzg.computeBlobKzgProof(blob, commitment)
        if (!kzg.verifyBlobKzgProof(blob, commitment, proof))
          throw new Failure(6, 'KZG_PROOF_INVALID')
        return v
      } catch (error) {
        if (error instanceof Error && error.message === 'KZG_SETUP_MISMATCH')
          throw new Failure(6, 'KZG_SETUP_MISMATCH')
        throw error
      }
    }),
    check('freeBytes', async () => {
      const fs = await statfs(root, { bigint: true })
      const bytes = fs.bavail * fs.bsize
      if (bytes === 0n || bytes < BigInt(config.minimumFreeMiB) * 1048576n)
        throw new Failure(5, 'INSUFFICIENT_FREE_SPACE')
      return bytes.toString()
    }),
    check('gatewayPort', () => availablePort(config.gatewayPort)),
  ])
  checks.sort((a, b) => a.name.localeCompare(b.name, 'en'))
  const status = checks.reduce<Exit>(
    (max, c) => (c.status > max ? c.status : max),
    0,
  )
  return { status, data: { chainMode: config.chain.mode, checks } }
})
