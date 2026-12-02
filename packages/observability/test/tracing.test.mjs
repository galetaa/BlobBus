import assert from 'node:assert/strict'
import test from 'node:test'
import Fastify from 'fastify'
import { ServiceTelemetry, instrumentHttp } from '../dist/telemetry.js'
import { annotateTrace, tracedFetch, startSpan, inSpan, traceHeader } from '../dist/tracing.js'
import { safeLog } from '../dist/logging.js'

test('real concurrent HTTP requests retain W3C parent/child spans and redact credential/payload fields', async t => {
  const entries = [], sink = line => entries.push(JSON.parse(line))
  const upstream = Fastify(), downstream = Fastify()
  instrumentHttp(upstream, new ServiceTelemetry('dashboard', { environment: 'ci', logs: true, sink }))
  instrumentHttp(downstream, new ServiceTelemetry('demo-producer', { environment: 'ci', logs: true, sink }))
  downstream.get('/work', async request => {
    annotateTrace({ event_id: '0x' + 'ab'.repeat(32), cookie: 'secret-cookie', payload: 'private-payload', tx_hash: 'not a transaction hash' })
    return { parent: request.headers.traceparent }
  })
  const privateOrigin = await downstream.listen({ host: '127.0.0.1', port: 0 })
  upstream.get('/work', async () => {
    const response = await tracedFetch(privateOrigin + '/work', { headers: { authorization: 'Bearer secret-token', 'x-private': 'do-not-log' } })
    return response.json()
  })
  const publicOrigin = await upstream.listen({ host: '127.0.0.1', port: 0 })
  t.after(() => Promise.all([upstream.close(), downstream.close()]))
  const ids = ['11'.repeat(16), '22'.repeat(16)]
  const results = await Promise.all(ids.map(async id => {
    const response = await globalThis.fetch(publicOrigin + '/work', { headers: { traceparent: '00-' + id + '-' + '33'.repeat(8) + '-01' } })
    return response.json()
  }))
  for (let i = 0; i < ids.length; i++) {
    const spans = entries.filter(entry => entry.event === 'span' && entry.trace_id === ids[i])
    assert.equal(spans.length, 3)
    const root = spans.find(entry => entry.service === 'dashboard' && entry.operation === 'http.server')
    const client = spans.find(entry => entry.operation === 'http.client')
    const child = spans.find(entry => entry.service === 'demo-producer')
    assert.equal(root.parent_span_id, '33'.repeat(8)); assert.equal(client.parent_span_id, root.span_id); assert.equal(child.parent_span_id, client.span_id)
    assert.equal(child.event_id, '0x' + 'ab'.repeat(32)); assert.equal(results[i].parent, '00-' + ids[i] + '-' + client.span_id + '-01')
    assert.ok(spans.every(span => span.duration_seconds >= 0 && span.state === 'SUCCEEDED'))
  }
  assert.doesNotMatch(JSON.stringify(entries), /secret-token|secret-cookie|private-payload|do-not-log|127\.0\.0\.1|not a transaction/)
  const response = await globalThis.fetch(publicOrigin + '/work', { headers: { traceparent: '00-' + '0'.repeat(32) + '-' + '0'.repeat(16) + '-01' } }); await response.arrayBuffer()
  assert.ok(entries.filter(entry => entry.event === 'span').every(entry => entry.trace_id !== '0'.repeat(32)))
})

test('failed and disabled spans preserve the original exception and never retry or log its contents', async () => {
  const entries = [], error = new Error('sensitive failure'), span = startSpan('ops', 'ci', 'recovery.verify', { sink: line => entries.push(JSON.parse(line)) })
  let calls = 0
  await assert.rejects(inSpan(span, async () => { calls++; throw error }), actual => actual === error)
  assert.equal(calls, 1); assert.equal(entries[0].state, 'FAILED'); assert.doesNotMatch(JSON.stringify(entries), /sensitive failure/)
  assert.match(traceHeader(span), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  await inSpan(startSpan('ops', 'ci', 'recovery.verify', { enabled: false, sink: line => entries.push(JSON.parse(line)) }), async () => undefined)
  assert.equal(entries.length, 1)
})

test('a failed synchronous log sink cannot alter completed work or replace its original exception', async () => {
  const committed = { receipt: 'durable-result' }, original = new Error('original-work-error')
  let workCalls = 0, sinkCalls = 0
  const sink = () => { sinkCalls++; throw new Error('broken-log-sink') }
  const results = await Promise.allSettled([
    inSpan(startSpan('publisher', 'ci', 'admission', { sink }), async () => { workCalls++; return committed }),
    inSpan(startSpan('publisher', 'ci', 'attempt.submit', { sink }), async () => { workCalls++; throw original }),
  ])
  assert.equal(results[0].status, 'fulfilled')
  assert.equal(results[0].value, committed)
  assert.equal(results[1].status, 'rejected')
  assert.equal(results[1].reason, original)
  assert.equal(workCalls, 2, 'observability never retries a side effect')
  assert.equal(sinkCalls, 2, 'one completion observation per operation')
  assert.throws(() => safeLog('unknown-service', 'ci', 'info', 'span', {}, sink), /INVALID_LOG_CONTEXT/)
})
