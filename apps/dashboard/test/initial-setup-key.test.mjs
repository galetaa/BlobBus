import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { readSetupKey } from '../dist/initial-setup.js'

test('setup key accepts a private bounded file and rejects public permissions, symlinks and malformed bytes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-setup-key-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'setup.key'), key = randomBytes(32)
  await writeFile(file, key.toString('hex'), { mode: 0o600 })
  assert.deepEqual(await readSetupKey(file), key)
  assert.equal(await readSetupKey(undefined), undefined)
  await chmod(file, 0o644)
  await assert.rejects(readSetupKey(file))
  await chmod(file, 0o600)
  await symlink(file, join(directory, 'link'))
  await assert.rejects(readSetupKey(join(directory, 'link')))
  await writeFile(file, 'x'.repeat(64))
  await assert.rejects(readSetupKey(file))
  await writeFile(file, key.toString('hex') + '\n')
  await assert.rejects(readSetupKey(file))
})
