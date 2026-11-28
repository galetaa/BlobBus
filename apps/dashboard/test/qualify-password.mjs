// Local M0 measurement. Only timings and public implementation parameters leave the process.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { cpus, arch, platform } from 'node:os'
import process from 'node:process'
import { Passwords, passwordParameters } from '../dist/password.js'
const p = await Passwords.create(),
  input = randomBytes(32).toString('hex'),
  phc = await p.hash(input)
const times = []
for (let i = 0; i < 12; i++) {
  const start = performance.now()
  assert(await p.verify(input, phc))
  times.push(Number((performance.now() - start).toFixed(2)))
}
const pending = [p.verify(input, phc), p.verify(input, phc)]
await assert.rejects(p.verify(input, phc), { code: 'LOGIN_BUSY' })
assert.deepEqual(await Promise.all(pending), [true, true])
const sorted = [...times].sort((a, b) => a - b)
process.stdout.write(
  JSON.stringify(
    {
      node: process.version,
      platform: platform(),
      arch: arch(),
      cpu: cpus()[0].model,
      argon2Package: '0.45.2',
      parameters: passwordParameters,
      concurrencyLimit: 2,
      verifyMilliseconds: times,
      medianMilliseconds: Number(((sorted[5] + sorted[6]) / 2).toFixed(3)),
      p95Milliseconds: sorted[11],
    },
    null,
    2,
  ) + '\n',
)
