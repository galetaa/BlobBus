import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { cloudPool } from '../dist/cloud.js'

test('cloud SQL endpoints preserve DNS SNI and verify IPv4/IPv6 certificate identities without URI brackets', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'blobbus-cloud-config-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const ca = join(folder, 'ca.pem')
  // This is a configuration check; live TLS/CA rejection is exercised separately
  // by cloud-rls.mjs against the private PostgreSQL test server.
  await writeFile(ca, 'test CA material', { mode: 0o600 })
  for (const [authority, hostname, subjectaltname, servername] of [
    ['db.example.invalid', 'db.example.invalid', 'DNS:db.example.invalid', 'db.example.invalid'],
    ['127.0.0.1', '127.0.0.1', 'IP Address:127.0.0.1', undefined],
    ['[::1]', '::1', 'IP Address:0:0:0:0:0:0:0:1', undefined],
  ]) {
    const pool = cloudPool('runtime', {
      CLOUD_DATABASE_URL: 'postgresql://test:fixture@' + authority + ':5432/application',
      CLOUD_TLS_CA_FILE: ca,
    })
    try {
      assert.equal(pool.options.host, hostname)
      assert.equal(pool.options.ssl.servername, servername)
      assert.equal(pool.options.ssl.rejectUnauthorized, true)
      assert.equal(pool.options.ssl.ca, 'test CA material')
      const verify = pool.options.ssl.checkServerIdentity
      assert.equal(verify('ignored-caller-name.invalid', { subjectaltname }), undefined)
      assert.equal(
        verify(hostname, { subjectaltname: 'DNS:other.example.invalid' }).code,
        'ERR_TLS_CERT_ALTNAME_INVALID',
      )
    } finally {
      await pool.end()
    }
  }
})
