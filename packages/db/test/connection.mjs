// Helpers for the private cluster created by postgres.sh, never imported by runtime.
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { URL } from 'node:url'

export function fixturePassword() {
  const path = process.env.BB_TEST_PG_CREDENTIAL_FILE
  if (!path) return null // compatibility with an explicitly prepared Unix fixture
  const value = readFileSync(path, 'utf8').trim()
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('INVALID_TEST_PG_CREDENTIAL')
  return value
}

export function testDatabaseUrl(user, database = 'postgres') {
  const host = process.env.PGHOST
  if (!host) throw new Error('TEST_PG_HOST_REQUIRED')
  const url = new URL('postgresql://localhost:' + (process.env.PGPORT ?? '5432'))
  url.username = user
  url.pathname = '/' + database
  if (host.startsWith('/')) url.searchParams.set('host', host)
  else {
    if (host !== '127.0.0.1' && host !== 'localhost') throw new Error('TEST_PG_NOT_LOOPBACK')
    url.hostname = host
    const password = fixturePassword()
    if (!password) throw new Error('TEST_PG_CREDENTIAL_REQUIRED')
    url.password = password
  }
  return url.toString()
}

export async function createTestLogin(admin, name, group) {
  const { rows } = await admin.query(
    "SELECT format('CREATE ROLE %I LOGIN IN ROLE %I PASSWORD %L', $1::text, $2::text, $3::text) AS statement",
    [name, group, fixturePassword()],
  )
  await admin.query(rows[0].statement)
}
