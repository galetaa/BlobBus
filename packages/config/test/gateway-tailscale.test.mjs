import assert from 'node:assert/strict'
import { test } from 'node:test'
import { browserOrigin, gatewayTransport, isTailscaleIPv4 } from '../dist/gateway.js'

const ip = '100.80.12.34'
const origin = 'http://debian:3000'
test('Tailscale addresses are bounded to 100.64.0.0/10', () => {
  for (const host of ['100.64.0.0', '100.127.255.255', ip]) assert.equal(isTailscaleIPv4(host), true)
  for (const host of ['0.0.0.0', '127.0.0.1', '100.63.255.255', '100.128.0.0', '100.80.256.0', '100.080.0.0', '192.168.1.1']) assert.equal(isTailscaleIPv4(host), false)
})
test('Direct Tailscale HTTP needs an explicit matching origin and a private bind', () => {
  assert.equal(gatewayTransport('local-demo', origin, ip, 'true', origin), true)
  assert.equal(browserOrigin(origin, true, origin).cookie, 'bb_local_session')
  assert.throws(() => gatewayTransport('local-demo', origin, ip, 'true'))
  assert.throws(() => gatewayTransport('local-demo', origin, '0.0.0.0', 'true', origin))
  assert.throws(() => gatewayTransport('local-full', origin, ip, 'true', origin))
  assert.throws(() => gatewayTransport('local-demo', origin, ip, 'false', origin))
  assert.throws(() => gatewayTransport('local-demo', origin, ip, 'true', 'http://other:3000'))
  assert.throws(() => browserOrigin('http://other:3000', true, origin))
})
test('Existing loopback HTTP and HTTPS behavior is preserved', () => {
  const loop = 'http://127.0.0.1:3000'
  assert.equal(gatewayTransport('local-demo', loop, '127.0.0.1', 'true'), true)
  assert.throws(() => gatewayTransport('local-demo', loop, '0.0.0.0', 'true'))
  assert.equal(gatewayTransport('local-full', 'https://debian.example.ts.net', '127.0.0.1'), false)
  assert.equal(browserOrigin('https://debian.example.ts.net', false).cookie, '__Host-bb_session')
})
