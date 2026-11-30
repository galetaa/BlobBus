import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { localLauncherControl, controlLocalLauncher } from '../src/local-launcher-control.ts'

test('private launcher channel reports status, rejects browser/wrong-token requests and stops only its owner', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-launcher-control-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  let stopping = 0, control
  const status = { ready: false, origin: 'http://127.0.0.1:3000', services: ['dashboard'] }
  control = await localLauncherControl(directory, () => {
    stopping++
    void control.close()
  }, () => status)
  t.after(() => control.close())
  const saved = JSON.parse(await readFile(join(directory, 'launcher.json'), 'utf8'))
  const request = (headers) => globalThis.fetch(`http://127.0.0.1:${saved.port}/stop`, { method: 'POST', headers })
  assert.equal((await request({ authorization: 'Bearer ' + '0'.repeat(64) })).status, 403)
  assert.equal((await request({ authorization: 'Bearer ' + saved.token, origin: 'https://example.test' })).status, 403)
  assert.equal(stopping, 0)
  const view = await controlLocalLauncher(directory, 'status')
  assert.equal(view.state, 'STARTING')
  assert.equal(view.running, true)
  assert.equal(JSON.stringify(view).includes(saved.token), false)
  await assert.rejects(localLauncherControl(directory, () => {}, () => status), { message: 'LOCAL_LAUNCHER_ALREADY_RECORDED' })
  status.ready = true
  assert.equal((await controlLocalLauncher(directory, 'status')).state, 'READY')
  assert.equal((await controlLocalLauncher(directory, 'stop')).running, false)
  assert.equal(stopping, 1)
  assert.equal((await controlLocalLauncher(directory, 'status')).state, 'STOPPED')
})

test('unreachable recorded process is never killed or claimed stopped', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-launcher-unreachable-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const control = await localLauncherControl(directory, () => {}, () => ({ ready: true, origin: 'http://127.0.0.1:3000', services: [] }))
  const content = await readFile(join(directory, 'launcher.json'), 'utf8')
  await control.close()
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(directory, 'launcher.json'), content, { mode: 0o600 })
  await assert.rejects(controlLocalLauncher(directory, 'stop'), { message: 'LOCAL_LAUNCHER_UNREACHABLE' })
  assert.equal(await readFile(join(directory, 'launcher.json'), 'utf8'), content)
})
