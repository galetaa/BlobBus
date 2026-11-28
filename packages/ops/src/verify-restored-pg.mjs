// Invoked by the isolated drill, using only its freshly created socket.
import pg from 'pg'
import { verifyStore } from '@blobbus/db/migrations'

const pool = new pg.Pool({ max: 1 })
try {
  for (const store of ['control', 'publisher', 'reader'])
    await verifyStore(pool, store)
} finally {
  await pool.end()
}
