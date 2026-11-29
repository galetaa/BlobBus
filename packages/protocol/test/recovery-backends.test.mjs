import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import process from 'node:process'
import { URL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { numberToHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { matchesProducer } from '../dist/index.js'
import fixture from '../../../fixtures/bb1/appendix-c.json' with { type: 'json' }

test('publisher recovery and viem agree on BB-1 signatures and EOA addresses', async (t) => {
  const worker = new Worker(new URL('../dist/node/recovery-worker.js', import.meta.url))
  t.after(() => worker.terminate())
  const width = Number(process.env.BB_RECOVERY_CASES ?? 64)
  assert(Number.isSafeInteger(width) && width >= 1 && width <= 100000)
  const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
  const word = (n) => numberToHex(n, { size: 32 })
  const accounts = Array.from({ length: 16 }, (_, i) => privateKeyToAccount(word(i + 1)))
  const hash = createHash('sha256')
  const parityCounts = { '1b': 0, '1c': 0 }
  let checked = 0
  async function check(tuples, expected) {
    const received = once(worker, 'message')
    worker.postMessage(tuples)
    const [actual] = await received
    assert.deepEqual(actual, expected)
    assert.deepEqual(await Promise.all(tuples.map((args) => matchesProducer(...args))), expected)
    hash.update(JSON.stringify([tuples, actual]) + '\n')
    checked += tuples.length
  }
  const { event, expected } = fixture
  await check([
    [expected.eventId, event.signature, event.producer],
    [expected.checkpointId, expected.checkpointSignature, event.producer],
  ], [true, true])
  for (let i = 0; i < width; i++) {
    const account = accounts[i % accounts.length]
    const producer = account.address.toLowerCase()
    const digest = '0x' + createHash('sha256').update('bb-recovery-v1/' + i).digest('hex')
    const sig = await account.sign({ hash: digest })
    const v = sig.slice(-2)
    parityCounts[v]++
    const r = sig.slice(0, 66)
    const s = BigInt('0x' + sig.slice(66, -2))
    const flipped = v === '1b' ? '1c' : '1b'
    const highS = r + word(order - s).slice(2) + flipped
    const variants = [
      sig.slice(0, -2), sig + '00', sig.slice(0, -2) + '00',
      word(0) + sig.slice(66), word(order) + sig.slice(66),
      r + word(0).slice(2) + v, highS, sig.slice(0, -2) + flipped,
      word(5) + word(1).slice(2) + v,
    ]
    const rows = [
      [digest, sig, producer],
      [digest, sig, accounts[(i + 1) % accounts.length].address.toLowerCase()],
      [word(i + 1), sig, producer],
      ...variants.map((signature) => [digest, signature, producer]),
    ]
    await check(rows, rows.map((_, index) => index === 0))
  }
  if (width >= 64) assert(parityCounts['1b'] > 0 && parityCounts['1c'] > 0)
  const output = process.env.BB_RECOVERY_EVIDENCE
  if (output) {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
    writeFileSync(output, JSON.stringify({
      requirement: 'REQ-PROTO-002', unsignedDigestSeed: 'bb-recovery-v1',
      generatedSignatures: width, tupleComparisons: checked, parityCounts,
      traceSha256: hash.digest('hex'), commit: git('rev-parse', 'HEAD'),
      trackedChanges: Boolean(git('status', '--porcelain', '--untracked-files=no')),
      node: process.version, wasmPackage: 'tiny-secp256k1@2.2.5',
    }, null, 2) + '\n', { flag: 'wx' })
  }
})
