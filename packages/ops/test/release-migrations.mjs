// Run only through packages/db/test/postgres.sh in its disposable database.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { URL } from 'node:url'
import pg from 'pg'
import { migrateStore, verifyStore } from '@blobbus/db/migrations'
import { migrateProducer } from '../../../apps/demo-producer/dist/database.js'
import { migrateConsumer } from '../../../apps/demo-consumer/dist/database.js'
import { provisionDirect } from '../../sdk/dist/direct-journal.js'
import { createTestLogin } from '../../db/test/connection.mjs'

test('record applied SQL checksums on fresh stores, verify runtime access and repeat each migration', async (t) => {
  const pool = (user) => {
    const p = new pg.Pool({ user, max: 1 })
    t.after(() => p.end())
    return p
  }
  const admin = pool('bb_test_admin')
  await admin.query(await readFile(new URL('../../../infra/postgres/cloud-roles.sql', import.meta.url), 'utf8'))
  await createTestLogin(admin, 'bb_release_cloud_reader', 'bb_cloud_app')
  await createTestLogin(admin, 'bb_release_cloud_migrator', 'bb_cloud_migrator')
  const local = pool('bb_test_migrator')
  const stores = {}
  for (const store of ['publisher', 'reader', 'control', 'bb_cloud']) {
    const cloud = store === 'bb_cloud'
    const owner = cloud ? pool('bb_release_cloud_migrator') : local
    const runtime = pool(cloud ? 'bb_release_cloud_reader' : 'bb_test_' + store)
    const first = await migrateStore(owner, store)
    await verifyStore(runtime, store)
    const second = await migrateStore(owner, store)
    assert.equal(first.previousVersion, 0)
    assert.equal(first.applied, first.version)
    assert.equal(second.applied, 0)
    const { rows } = await runtime.query('SELECT version,name,digest FROM '+store+'.schema_migrations ORDER BY version')
    stores[store] = rows.map(r=>({version:r.version, path:'packages/db/migrations/'+r.name,sha256:r.digest}))
  }
  const context = { chainId:'1',appId:'0x'+'11'.repeat(32),registry:'0x'+'22'.repeat(20),
    payer:'0x'+'33'.repeat(20),upstreamPayer:'0x'+'44'.repeat(20),initialNonce:'0',totalWei:'0' }
  for (const [name, apply, dir] of [
    ['producer', migrateProducer, 'apps/demo-producer/migrations'],
    ['consumer', migrateConsumer, 'apps/demo-consumer/migrations'],
    ['direct', file=>provisionDirect(file,context), 'packages/sdk/migrations'],
  ]) {
    const file = join(process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST,name+'.sqlite')
    apply(file)
    apply(file)
    const db=new DatabaseSync(file,{readOnly:true})
    try {
      const rows=db.prepare('SELECT version,digest FROM '+name+'_migrations ORDER BY version').all()
      const { readdir }=await import('node:fs/promises')
      const names=(await readdir(new URL('../../../'+dir+'/',import.meta.url))).filter(f=>f.endsWith('.sql')).sort()
      assert.equal(rows.length,names.length)
      assert.equal(db.prepare('PRAGMA user_version').get().user_version,rows.length)
      stores[name]=rows.map((r,i)=>({version:r.version,path:dir+'/'+names[i],sha256:r.digest}))
    } finally {db.close()}
  }
  await writeFile(process.env.BB_RELEASE_MIGRATIONS, JSON.stringify({scope:'disposable-postgresql-and-sqlite',stores},null,2)+'\n',{flag:'wx'})
})
