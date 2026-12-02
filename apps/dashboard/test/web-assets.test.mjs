import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { webAsset } from '../src/web-assets.ts'

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'bb-web-assets-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = join(base, 'static')
  await mkdir(join(root, 'chunks', 'pages'), { recursive: true })
  await mkdir(join(root, 'css'), { recursive: true })
  await mkdir(join(root, 'buildId'), { recursive: true })
  await writeFile(join(root, 'chunks', 'pages', '[[...segments]]-hash.js'), 'console.log("ready")')
  await writeFile(join(root, 'css', 'hash.css'), 'body{color:black}')
  await writeFile(join(root, 'buildId', '_buildManifest.js'), 'self.__BUILD_MANIFEST={}')
  await writeFile(join(base, 'secret.js'), 'not public')
  return { base, root }
}

test('resolves the encoded catch-all JS chunk, CSS and build manifest with correct media types', async (t) => {
  const { root } = await fixture(t)
  for (const [url, type, text] of [
    ['/_next/static/chunks/pages/%5B%5B...segments%5D%5D-hash.js', 'application/javascript; charset=utf-8', 'console.log("ready")'],
    ['/_next/static/css/hash.css?v=1', 'text/css; charset=utf-8', 'body{color:black}'],
    ['/_next/static/buildId/_buildManifest.js', 'application/javascript; charset=utf-8', 'self.__BUILD_MANIFEST={}'],
  ]) {
    const asset = await webAsset(root, url)
    assert.ok(asset)
    assert.equal(asset.type, type)
    assert.equal(asset.size, Buffer.byteLength(text))
    assert.equal(await readFile(asset.filename, 'utf8'), text)
  }
})

test('missing chunks, nonstatic paths, invalid URLs, and directory requests are not assets', async (t) => {
  const { root } = await fixture(t)
  for (const path of [
    '/method', '/_next/static/', '/_next/static/chunks/old-build.js', '/_next/static/css/', '/_next/static/css', '/_next/static/%ZZ.js', '/_next/static/chunks/pages/%00.js', '/_next/static/chunks/pages/%2fetc.js', '/_next/static/chunks/pages/%5cetc.js', '/_next/static/chunks/pages/%252e%252e.js', '/_next/static/chunks/pages/unknown.html',
  ]) assert.equal(await webAsset(root, path), undefined, path)
})

test('rejects traversal and symlinks escaping the production static directory', async (t) => {
  const { root, base } = await fixture(t)
  await symlink(join(base, 'secret.js'), join(root, 'secret-link.js'))
  for (const path of [
    '/_next/static/../secret.js', '/_next/static/%2e%2e/secret.js', '/_next/static/%2e%2e%2fsecret.js', '/_next/static/secret-link.js',
  ]) assert.equal(await webAsset(root, path), undefined, path)
})
import { Buffer } from 'node:buffer'
