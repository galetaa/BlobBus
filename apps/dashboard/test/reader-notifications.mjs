import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { notificationFrames } from '@blobbus/config/notification'
import { createHash, randomUUID } from 'node:crypto'
import { evaluateCheckpoints } from '../../reader/dist/checkpoints.js'
import { inTransaction } from '@blobbus/db/transaction'

export async function checkNotifications({
  db,
  admin,
  ctx,
  appId,
  keyId,
  upstream,
  bearer,
  view,
  viewerPass,
  owner,
  base,
  eventId,
  evidence,
}) {
  // Release both browsers' current detail subscriptions before checking the principal quota.
  await Promise.all([
    view.goto(base + '/profile'),
    owner.goto(base + '/profile'),
  ])
  const wire = Buffer.from(eventId.slice(2), 'hex'),
    url = upstream + '/v1/notifications?appId=' + appId
  const headers = {
    accept: 'text/event-stream',
    authorization: 'Bearer ' + bearer,
  }
  const open = (extra = {}, signal = globalThis.AbortSignal.timeout(30000)) =>
    globalThis.fetch(url, { headers: { ...headers, ...extra }, signal })
  const openStream = async (extra = {}) => {
    const abort = new globalThis.AbortController()
    const res = await open(
      extra,
      globalThis.AbortSignal.any([
        abort.signal,
        globalThis.AbortSignal.timeout(30000),
      ]),
    )
    assert.equal(res.status, 200)
    const frames = notificationFrames(res.body)
    const next = async () => {
      for (;;) {
        const { value, done } = await frames.next()
        if (done) throw new Error('SSE_CLOSED')
        if (value) return value
      }
    }
    assert.equal((await frames.next()).value, null)
    return { next, abort, frames }
  }
  const update = (c = db) =>
    c.query(
      'UPDATE reader.event_validation SET revision=revision+1 WHERE context_id=$1 AND event_id=$2 RETURNING revision',
      [ctx, wire],
    )
  assert.equal(
    (await globalThis.fetch(url, { headers: { accept: 'text/event-stream' } }))
      .status,
    401,
  )
  assert.equal((await open({ accept: 'application/json' })).status, 406)
  assert.equal(
    (await globalThis.fetch(url + '&apiKey=forbidden', { headers })).status,
    400,
  )
  const bad = await open({ 'last-event-id': 'forgotten' })
  assert.equal(bad.status, 409)
  assert.equal((await bad.json()).error.code, 'SSE_RESYNC_REQUIRED')
  const cursors = async () =>
    (
      await db.query(
        'SELECT subscription_id,lane_pk,last_acked_sequence,revision FROM reader.subscription_lane_cursors ORDER BY subscription_id,lane_pk',
      )
    ).rows
  const before = await cursors()
  assert(before.length > 0)
  const controls = await openStream()
  assert((await evaluateCheckpoints(db, ctx)) > 0)
  assert.equal((await controls.next()).kind, 'checkpoint_changed')
  await db.query(
    "UPDATE reader.scan_cursors SET halted_reason='FINALITY_CONTRADICTION',revision=revision+1 WHERE context_id=$1",
    [ctx],
  )
  let halt
  do {
    halt = await controls.next()
  } while (halt.kind === 'checkpoint_changed')
  assert.equal(halt.kind, 'system_halted')
  assert.equal(halt.data.appId, appId)
  await db.query(
    'UPDATE reader.scan_cursors SET halted_reason=NULL,revision=revision+1 WHERE context_id=$1',
    [ctx],
  )
  controls.abort.abort()
  const stream = await openStream()
  const committed = (await update()).rows[0].revision
  const first = await stream.next()
  assert.deepEqual(Object.keys(first.data).sort(), [
    'eventId',
    'occurredAt',
    'revision',
  ])
  assert.equal(first.data.eventId, eventId)
  assert.equal(first.data.revision, committed)
  stream.abort.abort()
  const rolledBack = '8000001'
  await assert.rejects(
    inTransaction(db, async (c) => {
      await c.query(
        'UPDATE reader.event_validation SET revision=$3 WHERE context_id=$1 AND event_id=$2',
        [ctx, wire, rolledBack],
      )
      throw new Error('ROLLBACK_FIXTURE')
    }),
    /ROLLBACK_FIXTURE/,
  )
  const hidden = (
    await db.query(
      'SELECT e.event_id FROM reader.event_contents e JOIN reader.lanes l ON l.id=e.lane_pk WHERE e.context_id=$1 AND e.service_class=1 LIMIT 1',
      [ctx],
    )
  ).rows[0].event_id
  // An out-of-scope notification and a forged reference must both disappear during replay.
  await db.query(
    "SELECT reader.notify_hint($1,'event_changed',$2,'99'),reader.notify_hint($1,'event_changed',$3,'100')",
    [ctx, '0x' + hidden.toString('hex'), '0x' + 'ff'.repeat(32)],
  )
  const secondRevision = (await update()).rows[0].revision
  const replay = await openStream({ 'last-event-id': first.id })
  const second = await replay.next()
  assert.equal(second.data.revision, secondRevision)
  assert.equal(second.data.eventId, eventId)
  const extra = []
  for (let n = 0; n < 3; n++) extra.push(await openStream())
  const quota = await open()
  assert.equal(quota.status, 429)
  for (const s of extra) s.abort.abort()
  replay.abort.abort()
  await delay(100)
  const slow = await openStream({ 'x-test-hold-sse': '1' })
  await update()
  const held = await slow.next()
  await inTransaction(db, async (c) => {
    for (let n = 0; n < 1001; n++) await update(c)
  })
  await assert.rejects(slow.next(), /terminated|SSE_CLOSED|socket/i)
  slow.abort.abort()
  const expired = await open({ 'last-event-id': held.id })
  assert.equal(expired.status, 409)
  assert.equal((await expired.json()).error.code, 'SSE_RESYNC_REQUIRED')
  assert.deepEqual(await cursors(), before)
  const sub = (
    await db.query(
      "SELECT id FROM reader.subscriptions WHERE name='visible' AND context_id=$1",
      [ctx],
    )
  ).rows[0].id
  await admin.query(
    "INSERT INTO control.delivery_grants SELECT $1,$2,$3,unnest(ARRAY['deliveries:consume','payload:read'])",
    [keyId, Buffer.from(appId.slice(2), 'hex'), sub],
  )
  const poll = await globalThis.fetch(
    upstream + '/v1/subscriptions/' + sub + '/deliveries/poll',
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + bearer,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ consumerId: randomUUID(), waitMs: 0 }),
    },
  )
  assert.equal(poll.status, 200)
  assert((await poll.json()).deliveries.some((d) => d.eventId === eventId))
  const leases = async () =>
    (
      await db.query(
        'SELECT delivery_id,expires_at FROM reader.delivery_leases ORDER BY delivery_id',
      )
    ).rows
  const claimed = await leases()
  assert(claimed.length > 0)
  const api = await view.request.get(base + '/bff/v1/events/' + eventId)
  assert.equal(api.status(), 200)
  const refreshed = await api.json()
  const metadata = base + '/bff/v1/events/' + eventId
  // Wait for the mount GET and the subscription's initial reconciliation. Only
  // a subsequently delivered hint should trigger the next read on this healthy stream.
  const baseline = Promise.withResolvers()
  let reads = 0
  const onRead = (res) => {
    if (res.url() === metadata && res.status() === 200 && ++reads === 2)
      baseline.resolve(res)
  }
  view.on('response', onRead)
  const gate = view.waitForResponse((r) =>
    r.url().includes('/bff/v1/notifications'),
  )
  try {
    await view.goto(base + '/events/' + eventId)
    assert.equal((await gate).status(), 200)
    const initial = await Promise.race([
      baseline.promise,
      delay(15000, undefined, { ref: false }),
    ])
    assert(initial, 'Missing metadata reconciliation after initial subscribe')
    assert.equal(
      (await initial.json()).validationRevision,
      refreshed.validationRevision,
    )
  } finally {
    view.off('response', onRead)
  }
  const nextRead = view.waitForResponse((r) => r.url() === metadata)
  const live = (await update()).rows[0].revision
  const seen = await (await nextRead).json()
  assert.equal(seen.validationRevision, live)
  assert(BigInt(live) > BigInt(refreshed.validationRevision))
  // Revoking the reader key must cut off an already open connection during idle time.
  const revoked = await openStream()
  await admin.query(
    'UPDATE control.api_keys SET revoked_at=clock_timestamp() WHERE key_id=$1',
    [keyId],
  )
  await assert.rejects(revoked.next(), /terminated|SSE_CLOSED|socket/i)
  revoked.abort.abort()
  await admin.query(
    'UPDATE control.api_keys SET revoked_at=NULL WHERE key_id=$1',
    [keyId],
  )
  await view.goto(base + '/profile')
  assert.deepEqual(await cursors(), before)
  // Simulate an unavailable stream at the browser. The ordinary evidence GET
  // remains available and must refresh while the real BFF connection is down.
  await view.route('**/bff/v1/notifications', (route) =>
    route.fulfill({ status: 503, body: '' }),
  )
  await view.goto(base + '/events/' + eventId)
  await view.getByText('Данные обновляются после разрыва связи.').waitFor()
  const fallbackRevision = (await update()).rows[0].revision
  await view.waitForResponse(
    async (res) =>
      res.url() === base + '/bff/v1/events/' + eventId &&
      (await res.json()).validationRevision === fallbackRevision,
  )
  await view.goto(base + '/profile')
  await view.unroute('**/bff/v1/notifications')
  // Isolate the idle deadline from profile/catalog GETs in the open browser.
  const streamLogin = await globalThis.fetch(base + '/bff/v1/auth/login', {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ login: 'metadata.viewer', password: viewerPass }),
  })
  assert.equal(streamLogin.status, 200)
  const cookie = streamLogin.headers.get('set-cookie').split(';')[0]
  const tokenDigest = createHash('sha256')
    .update(Buffer.from(cookie.split('=')[1], 'base64url'))
    .digest()
  const local = await globalThis.fetch(base + '/bff/v1/notifications', {
    headers: { cookie, accept: 'text/event-stream' },
    signal: globalThis.AbortSignal.timeout(15000),
  })
  assert.equal(local.status, 200)
  const localFrames = notificationFrames(local.body)
  assert.equal((await localFrames.next()).value, null)
  await update()
  const localHint = (await localFrames.next()).value
  assert.equal(localHint.data.eventId, eventId)
  const foreign = await owner.request.get(base + '/bff/v1/notifications', {
    headers: { accept: 'text/event-stream', 'last-event-id': localHint.id },
  })
  assert.equal(foreign.status(), 409)
  const expiry = async () =>
    (
      await admin.query(
        'SELECT idle_expires_at FROM control.sessions WHERE token_digest=$1 AND revoked_at IS NULL',
        [tokenDigest],
      )
    ).rows
  const idle = await expiry()
  assert.equal(idle.length, 1)
  await delay(3500)
  assert.deepEqual(await expiry(), idle)
  await admin.query(
    'UPDATE control.sessions SET revoked_at=clock_timestamp() WHERE token_digest=$1 AND revoked_at IS NULL',
    [tokenDigest],
  )
  const closed = await localFrames.next().then(
    (x) => x.done,
    (e) => /terminated|socket/i.test(e.message),
  )
  assert.equal(closed, true)
  assert.deepEqual(await leases(), claimed)
  if (evidence)
    await writeFile(
      join(evidence, 'notifications.json'),
      JSON.stringify(
        {
          source: 'LOCAL_POSTGRESQL_READER_BFF_CHROMIUM',
          checkedAt: new Date().toISOString(),
          eventId,
          firstRevision: committed,
          replayedRevision: secondRevision,
          rolledBackRevision: rolledBack,
          connectionQuota: quota.status,
          slowQueueLimit: 1000,
          committedBurst: 1001,
          evictedCursor: expired.status,
          snapshotAfterOverflow: refreshed.validationRevision,
          browserRefetchedRevision: live,
          idleRevocationClosed: true,
          ackCursorsUnchanged: before.length,
          durablePollRecoveredEvent: eventId,
          leasesUnchanged: claimed.length,
          fallbackRevision,
          foreignBrowserCursor: foreign.status(),
          idleSessionUnchanged: true,
          revokedSessionClosed: closed,
        },
        null,
        2,
      ) + '\n',
    )
}
