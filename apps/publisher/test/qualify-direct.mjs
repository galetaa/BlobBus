import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { URL, fileURLToPath } from 'node:url'
import process from 'node:process'
import { readFileSync } from 'node:fs'
import { privateKeyToAccount } from 'viem/accounts'

export async function qualifyDirect({
  env,
  payer,
  endpoint,
  bearer,
  write,
  path,
  ids,
}) {
  const run = promisify(execFile)
  const cli = fileURLToPath(
    new URL('../../demo-producer/dist/direct-cli.js', import.meta.url),
  )
  const fallback = privateKeyToAccount(
    readFileSync(path('second-payer'), 'utf8').trim(),
  ).address.toLowerCase()
  const outage = createServer((_req, res) => res.writeHead(503).end())
  outage.listen(0, '127.0.0.1')
  await once(outage, 'listening')
  const policy = {
    version: 1,
    automatic: false,
    allowedReasons: ['DISPATCH_DELAY'],
    minWaitMs: 0,
    allowPaidDuplicate: true,
    maxTxWei: '100000000000000000',
    requiredTransport: 'CALLDATA',
  }
  const operationId = '92000000-0000-4000-8000-000000000001'
  const local = {
    ...env,
    BB_SCHEMAS_DIR: env.BB_SCHEMA_DIR,
    BB_EL_URL_FILE: write('fallback-el', process.env.M0_EL),
    BB_DIRECT_SETTINGS_FILE: write(
      'direct-settings.json',
      JSON.stringify({
        payer: fallback,
        upstreamPayer: payer,
        initialNonce: '0',
        totalWei: '100000000000000000',
        policy,
        fees: {
          maxFeePerGas: '5000000000',
          maxPriorityFeePerGas: '1000000000',
          maxFeePerBlobGas: '1000000000',
          maxGasLimit: '5000000',
          gasMarginBps: '12000',
        },
      }),
    ),
    BB_PRODUCER_DB_FILE: path('dispatch-producer.sqlite'),
    BB_DIRECT_DB_FILE: path('direct.sqlite'),
    BB_DIRECT_KEY_FILE: path('second-payer'),
    BB_PUBLISHER_ORIGIN: endpoint,
    BB_READER_ORIGIN: 'http://127.0.0.1:' + outage.address().port,
    BB_PUBLISHER_CREDENTIAL_FILE: write('direct-read-credential', bearer),
    BB_READER_CREDENTIAL_FILE: path('direct-read-credential'),
    BB_DIRECT_FAMILY_ID: operationId,
    BB_DIRECT_COMMAND_FILE: write(
      'direct-command.json',
      JSON.stringify({
        operationId,
        mode: 'MANUAL',
        reason: 'DISPATCH_DELAY',
        eventIds: ids,
      }),
    ),
  }
  async function invoke(action) {
    const { stdout } = await run(process.execPath, [cli, action], {
      env: local,
      timeout: 120000,
    })
    return JSON.parse(stdout)
  }
  try {
    await invoke('provision')
    const plan = await invoke('prepare')
    assert.equal(plan.transport, 'CALLDATA')
    let status = await invoke('submit')
    const end = Date.now() + 600000
    while (!['MINED_SUCCESS', 'FINAL_SUCCESS'].includes(status.state)) {
      assert(Date.now() < end, 'direct inclusion timeout')
      await sleep(1000)
      status = await invoke(status.state === 'UNKNOWN' ? 'submit' : 'reconcile')
    }
    return async () => {
      let s = status
      while (s.state !== 'FINAL_SUCCESS') {
        assert(Date.now() < end, 'direct finality timeout')
        await sleep(1000)
        s = await invoke('reconcile')
      }
      const db = new DatabaseSync(local.BB_DIRECT_DB_FILE, { readOnly: true })
      try {
        const account = db
          .prepare(
            'SELECT payer,reserved_wei,finalized_wei FROM direct_account',
          )
          .get()
        const selected = db
          .prepare(
            'SELECT f.canonical_height AS blockNumber,f.batch_hash AS batchHash,a.tx_hash AS txHash FROM direct_families f JOIN direct_attempts a ON f.id=a.family_id AND a.generation=f.canonical_attempt WHERE f.id=?',
          )
          .get(operationId)
        const { probes } = JSON.parse(
          db
            .prepare('SELECT decision FROM direct_families WHERE id=?')
            .get(operationId).decision,
        )
        assert.equal(probes.length, 60)
        assert(
          probes.every(
            (p) => p.publisher === 'FOUND' && p.reader === 'UNKNOWN',
          ),
        )
        assert.equal(account.reserved_wei, '0')
        assert(BigInt(account.finalized_wei) > 0n)
        write(
          'direct-receipt.json',
          JSON.stringify({
            ...selected,
            ...account,
            operationId,
            events: ids,
            transport: s.transport,
            mode: 'MANUAL',
            observation: { publisher: 'FOUND', reader: 'UNKNOWN' },
          }),
        )
      } finally {
        db.close()
      }
    }
  } finally {
    await new Promise((resolve) => outage.close(resolve))
  }
}
