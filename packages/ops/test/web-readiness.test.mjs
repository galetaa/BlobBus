import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import { verifyDashboardAssets } from '../src/web-readiness.ts'

async function fakeDashboard(t, behavior) {
  const requests = []
  const server = createServer((req, res) => {
    requests.push([req.method, req.url])
    const html = '<html><link rel="stylesheet" href="/_next/static/css/hash.css"><script src="/_next/static/chunks/pages/%5B%5B...segments%5D%5D-hash.js"></script></html>'
    if (req.url === '/method') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      return res.end(behavior === 'missing-manifest' ? '<html>Loading</html>' : html)
    }
    const expected = req.url.endsWith('.css') ? 'text/css' : 'application/javascript'
    const type = behavior === 'html-fallback' ? 'text/html' : expected
    const status = behavior === 'missing-file' ? 404 : 200
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': '9' })
    return res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((done) => server.close(done)))
  return { origin: 'http://127.0.0.1:' + server.address().port, requests }
}

test('readiness checks CSS and percent-encoded JS URLs from actual HTML', async (t) => {
  const { origin, requests } = await fakeDashboard(t, 'ready')
  await verifyDashboardAssets(origin)
  assert.deepEqual(requests.sort(), [
    ['GET', '/method'],
    ['HEAD', '/_next/static/chunks/pages/%5B%5B...segments%5D%5D-hash.js'],
    ['HEAD', '/_next/static/css/hash.css'],
  ])
})
for (const behavior of ['html-fallback', 'missing-file', 'missing-manifest']) {
  test('readiness rejects ' + behavior, async (t) => {
    const { origin } = await fakeDashboard(t, behavior)
    await assert.rejects(verifyDashboardAssets(origin), (error) => error.status === 4 && error.message === 'DASHBOARD_ASSETS_UNAVAILABLE')
  })
}
