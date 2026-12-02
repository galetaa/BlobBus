import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { LocalProcesses } from '../src/local-processes.ts'

test('supervisor propagates only a fixed safe dashboard startup code', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-dashboard-diagnostic-'))
  const fixture = join(directory, 'dashboard.mjs')
  const processes = new LocalProcesses()
  t.after(async () => { await processes.close(); await rm(directory, { recursive: true, force: true }) })
  await writeFile(fixture, "import process from 'node:process'; process.stderr.write('arbitrary child text\\nDASHBOARD_START_FAILED_LISTEN_EADDRINUSE\\n'); process.exitCode = 1; process.disconnect()")
  await assert.rejects(processes.http('dashboard', fixture, [], { PATH: process.env.PATH }), { message: 'DASHBOARD_START_FAILED_LISTEN_EADDRINUSE' })
})
